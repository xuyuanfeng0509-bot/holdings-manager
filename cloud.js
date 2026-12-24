/* 云服务客户端 —— 单例，Auth / Database / Storage / LLM 共用 */
(function () {
  const cfg = window.PUBLIC_CONFIG;
  /* 这两处以前是静默抛错：cloud.js 在 app.js 之前执行，那时 app.js 的 error 监听还没挂上，
     错误直接被吞，页面上只剩一句「Cloud is not defined」，看不出真因（2026-12-09 踩）。
     现在把原因记到 window.__hbCloudErr，出错提示条会显示出来。 */
  if (!window.WorkBuddyCloud) {
    window.__hbCloudErr = "云 SDK 未加载";
    throw new Error("SDK 未加载：vendor/workbuddy-cloud-sdk.js");
  }
  if (!cfg) {
    window.__hbCloudErr = "config.js 没跑起来";
    throw new Error("缺少云服务配置：config.js");
  }

  let cloud = null;
  try {
    cloud = window.WorkBuddyCloud.createWorkBuddyCloud({
      endpoint: cfg.endpoint,
      oauthRelayBaseUrl: cfg.oauthRelayBaseUrl,
      publishableKey: cfg.publishableKey
    });
  } catch (e) {
    window.__hbCloudErr = "云 SDK 初始化失败：" + (e && e.message);
    throw e;
  }

  /* 写之前先确认还带着登录凭证。
     SDK 注入 Authorization 时，拿不到 token 会「悄悄不设这个头」，
     请求就变成匿名身份 —— 数据被写到匿名账号名下，你既看不见也用不上
     （8 月那批 nav 缓存、今晚 22:57 那批都是这么来的）。宁可报错，也不要静默写脏数据。 */
  async function ensureToken() {
    let t = "";
    try { t = await cloud.auth.getAccessToken(); } catch (e) { t = ""; }
    if (!t) throw new Error("登录状态已失效，请退出后重新登录再试");
  }

  function unwrap({ data, error }) {
    if (error) {
      const e = new Error(error.message || "请求失败");
      e.code = error.code;
      e.kind = error.kind;
      throw e;
    }
    return data;
  }

  /* ---------- 直连鉴权接口（SDK 没封「手机号重置密码」，这里自己拼） ---------- */
  const AUTH_BASE = cfg.endpoint + "/.cloud/auth";
  function normPhone(p) {
    let d = String(p || "").replace(/\D/g, "");
    if (d.startsWith("0086")) d = d.slice(4);
    if (d.startsWith("86") && d.length === 13) d = d.slice(2);
    return /^1\d{10}$/.test(d) ? "+86 " + d : String(p || "");
  }
  async function authPost(path, body) {
    const r = await fetch(AUTH_BASE + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-wb-webapp-access-key": cfg.publishableKey },
      body: JSON.stringify(body)
    });
    let j = {};
    try { j = await r.json(); } catch (e) { j = {}; }
    if (!r.ok) {
      const msg = j.error_description || j.error || ("请求失败 HTTP " + r.status);
      const err = new Error(msg);
      err.status = r.status;
      throw err;
    }
    return j;
  }

  /* 记账 / 问一句用的模型 id（要改只改这一行，模型清单里没有会自动退回 Auto） */
  const ASK_MODEL = "deepseek-v4.1-flash";

  let modelCache = null;

  window.Cloud = {
    raw: cloud,
    auth: cloud.auth,

    /* ---------- 认证 ---------- */
    async session() {
      try {
        const { data } = await cloud.auth.getSession();
        return data || null;
      } catch (e) { return null; }
    },
    sendOtp: (phone) => cloud.auth.sendOtp({ phone }),
    verifyOtp: (p) => cloud.auth.verifyOtp(p),
    signInWithPassword: (phone, password) => cloud.auth.signInWithPassword({ phone: phone, password: password }),
    resetPassword: (oldPassword, newPassword) => cloud.auth.resetPasswordForOld({ oldPassword: oldPassword || "", newPassword: newPassword }),
    /* 手机号 + 短信验证码 → 设新密码（账号没密码时也能用） */
    async sendResetCode(phone) {
      const j = await authPost("/v1/verification", { phone_number: normPhone(phone), usage: "PASSWORD_RESET", target: "USER" });
      if (!j.verification_id) throw new Error("没拿到验证码凭据，稍后再试");
      return j.verification_id;
    },
    async resetPasswordByCode(phone, code, verificationId, newPassword) {
      const v = await authPost("/v1/verification/verify", { verification_id: verificationId, verification_code: String(code) });
      const token = v.verification_token;
      if (!token) throw new Error("验证码不对或已过期");
      await authPost("/v1/reset", { phone_number: normPhone(phone), new_password: newPassword, verification_token: token });
      // 改完密码顺手用新密码登一次，避免旧会话被服务端踢掉
      try { await cloud.auth.signInWithPassword({ phone: normPhone(phone), password: newPassword }); } catch (e) {}
      return true;
    },
    signOut: () => cloud.auth.signOut(),
    onAuthChange: (fn) => cloud.auth.onAuthStateChange(fn),

    /* ---------- 数据库 ---------- */
    async select(table, build, meta) {
      let q = cloud.database.from(table).select("*", meta ? { count: "exact" } : undefined);
      if (build) q = build(q);
      const result = await q;
      const rows = unwrap(result);
      if (meta && Number.isSafeInteger(result.count)) meta.count = result.count;
      return rows;
    },
    async insert(table, rows) {
      await ensureToken();
      return unwrap(await cloud.database.from(table).insert(rows).select());
    },
    /* 更新一行。拿到空返回先别急着报「没改成」，有两种完全不同的原因：
       ① 会话过期 —— 请求以匿名身份发出，RLS（owner_id = auth.uid()）把所有行都过滤掉，
          UPDATE 命中 0 行，返回空数组；
       ② 这条记录云端已经没了（别处删过），本机还留着旧缓存。
       所以先强制刷新一次会话再重试，还不行就查一下这行到底在不在，把话说准。 */
    async update(table, patch, id) {
      const run = () => cloud.database.from(table).update(patch).eq("id", id).select();
      let data = unwrap(await run());
      if (data && data.length) return data[0];

      try { await cloud.auth.refreshSession(); } catch (e) {}
      data = unwrap(await run());
      if (data && data.length) return data[0];

      /* 再看一眼身份：SDK 注入 Authorization 时，如果拿不到 access token 会**悄悄不设头**，
         请求就变成匿名身份 —— RLS 把行全过滤掉，PATCH 命中 0 行、返回空数组，且不报错。
         所以「能看不能改」八成就是这一条。 */
      let tok = "";
      try { tok = await cloud.auth.getAccessToken(); } catch (e) { tok = ""; }
      if (!tok) throw new Error("登录状态已失效（拿不到登录凭证），请到「我的」退出后重新登录再试");

      let exists = null;
      try {
        const rows = unwrap(await cloud.database.from(table).select("id").eq("id", id).limit(1));
        exists = !!(rows && rows.length);
      } catch (e) { exists = null; }
      if (exists === false) throw new Error("这条记录云端已不存在（可能已被删除），刷新页面后再试");
      if (exists === true) throw new Error("这行还在，但更新被拒绝：可能不是这个账号名下的记录");
      throw new Error("连不上数据库，请刷新页面后重试");
    },
    /* 删除（2026-12-06 修）：
       原实现「两次删都返回空数组 → 当作成功（幂等）」，问题是没法区分三种情况：
         a) 记录本来就不存在（幂等，可以当成功）
         b) 登录失效 / 无权限，被 RLS 静默过滤，实际没删掉
         c) 网络或后端异常
       而上一层的做法是「空数组就提示已删除」并清掉内存 —— 记录其实还在，
       刷新后原地复活，用户一头雾水。

       现在分三步判：
         1. 先确认拿得到 token（拿不到直接报「登录失效」）
         2. 删一次，有返回行 = 真删了
         3. 没返回行：再查一次「这条还在不在」
              · 查得到 → 还在，报失败
              · 查不到 → 当前账号下已不可见，可以当成功；但明确说明是「不可见」而非「确认不存在」
              · 查询本身失败 → 结果未确认，不能报成功
       注意：RLS 下「查不到」不等于「全库不存在」，只代表这个账号看不见。 */
    async remove(table, id) {
      const run = () => cloud.database.from(table).delete().eq("id", id).select();

      let tok = "";
      try { tok = await cloud.auth.getAccessToken(); } catch (e) { tok = ""; }
      if (!tok) throw new Error("登录状态已失效，无法确认删除结果，请到「我的」退出后重新登录再试");

      let data = unwrap(await run());
      if (data && data.length) return data;

      try { await cloud.auth.refreshSession(); } catch (e) {}
      data = unwrap(await run());
      if (data && data.length) return data;

      /* 两次都空：查一下它到底还在不在 */
      let rows = null;
      try {
        rows = unwrap(await cloud.database.from(table).select("id").eq("id", id).limit(1));
      } catch (e) { rows = null; }

      if (rows === null) {
        throw new Error("删除结果未确认（既没删到、也没查成功）。刷新页面看看这条还在不在，别重复点");
      }
      if (rows.length) {
        throw new Error("这条还在，删除没有生效：可能不是这个账号名下的记录，或权限不足");
      }
      /* 查不到：当前账号下确实看不见了。语义上只保证「不可见」，不影响使用 */
      return [];
    },
    /* 整表清空（注销账号用，2026-12-09 加）：
       按 owner_id 一次删掉这张表里当前账号的全部行，然后**回查一次**。
       判据和单条 remove 一致 —— 只认「查不到」，不看 delete 返回了什么：
       DELETE 的返回受服务端单次行数上限影响，可能只回 1000 行，
       所以返回行数只用来报数，「清干净了没」一律看回查。 */
    async purge(table, uid) {
      if (!uid) throw new Error("拿不到账号 ID，无法确定删除范围（已中止，未删任何数据）");
      let tok = "";
      try { tok = await cloud.auth.getAccessToken(); } catch (e) { tok = ""; }
      if (!tok) throw new Error("登录状态已失效，无法确认删除结果");

      const del = () => cloud.database.from(table).delete().eq("owner_id", uid).select("id");
      let rows = unwrap(await del());
      if (!rows || !rows.length) {
        try { await cloud.auth.refreshSession(); } catch (e) {}
        rows = unwrap(await del());
      }
      /* 回查：这才是「清干净了没」的唯一判据 */
      const left = unwrap(await cloud.database.from(table).select("id").eq("owner_id", uid).limit(1));
      if (left && left.length) throw new Error(table + " 表还有残留，没有清干净");
      return (rows || []).length;
    },
    /* 条件更新 = 抢锁（2026-12-06 加，用于分红防重复入账）：
       只在 where 条件仍成立时才改，返回被改的行使调用方知道「是不是我抢到的」。
       手机和电脑同时开着、或者 App 与 18:00 定时任务同时跑，
       两边都可能先判断「还没入账」再各写一笔流水 —— 加了这个就能只有一方成功。

       用法：claim("div_events", id, {status:"done"}, {status:"pending"})
       返回 [] 表示别人已经处理过，本次什么都不用做。 */
    async claim(table, id, patch, cond) {
      let q = cloud.database.from(table).update(patch).eq("id", id);
      Object.keys(cond || {}).forEach((k) => { q = q.eq(k, cond[k]); });
      const data = unwrap(await q.select());
      return data || [];
    },
    // 空白档案专用。只执行一次条件删除，不沿用 remove 的按 id 重试或不可见即成功逻辑。
    async removeEmptyHolding(uid, row, check) {
      await ensureToken();
      if (!uid || !row || String(row.owner_id) !== uid || !row.id || row.kind !== "fund" ||
          row.status !== "观望" || !/^\d{6}$/.test(row.code) ||
          ![row.shares, row.cost, row.realized].every(x => x != null && String(x).trim() && Number(x) === 0))
        throw Error("档案不符合清理条件");
      check();
      let q = cloud.database.from("holdings").delete().eq("id", row.id).eq("owner_id", uid)
        .eq("code", row.code).eq("kind", "fund").eq("status", "观望")
        .eq("shares", 0).eq("cost", 0).eq("realized", 0);
      for (const k of ["updated_at","name","category","prev_realized","first_buy_date","note","high_rate","stop_peak","stop_stage"]) {
        if (Object.prototype.hasOwnProperty.call(row, k)) q = row[k] == null ? q.is(k, null) : q.eq(k, row[k]);
      }
      const data = unwrap(await q.select());
      if (!Array.isArray(data) || data.length !== 1 || String(data[0].id) !== String(row.id) ||
          data[0].code !== row.code || String(data[0].owner_id) !== uid) throw Error("档案已变化或清理结果未确认");
    },
    /* 比对刚读到的值，并在同一条 UPDATE 中写入。未命中时调用方应重读。 */
    async updateIf(table, id, patch, expected) {
      await ensureToken();
      let query = cloud.database.from(table).update(patch).eq("id", id);
      for (const key of Object.keys(expected)) {
        const value = expected[key];
        query = value == null ? query.is(key, null) : query.eq(key, value);
      }
      const rows = unwrap(await query.select());
      return rows && rows.length ? rows[0] : null;
    },
    async upsert(table, rows, onConflict) {
      await ensureToken();
      let q = cloud.database.from(table).upsert(rows, onConflict ? { onConflict } : undefined);
      const data = unwrap(await q.select());
      /* main 设置整行提交，只有显式指定账号的设置保存才核对回执。 */
      const pref = table === "app_state" && rows.length === 1 && rows[0]?.key === "main" && rows[0];
      if (pref?.owner_id) {
        const row = Array.isArray(data) && data.length === 1 && data[0];
        const ordered = value => JSON.stringify(value, (k,v) => v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(Object.keys(v).sort().map(key => [key,v[key]])) : v);
        if (!row || row.key !== pref.key || String(row.owner_id) !== String(pref.owner_id) ||
            !row.value || typeof row.value !== "object" || Array.isArray(row.value) || ordered(pref.value) !== ordered(row.value))
          throw Error("无法确认设置已保存，请刷新后核对");
      }
      return data;
    },

    /* ---------- 文件 ---------- */
    /* 截图只用来识别，识别完就丢 —— 不做凭证留档（省存储，也不必维护查看入口） */

    /* ---------- 大模型（仅流式） ---------- */
    async models() {
      if (modelCache) return modelCache;
      const list = await cloud.llm.models.list();
      const arr = Array.isArray(list) ? list : (list && Array.isArray(list.data) ? list.data : []);
      modelCache = arr.filter((m) => m && m.disabled !== true);
      return modelCache;
    },
    /* 是否支持看图 */
    async visionModel() {
      const models = await this.models();
      return models.find((m) => m.supportsImages === true) || null;
    },
    /* ---------- 多轮对话 + 工具调用 ----------
       和 ask 分开写：ask 是单轮，App 里 5 个老功能在用，动它风险太大。
       模型按「免费 → 便宜 → 备用」顺序降级，任何一个抛错就换下一个。 */
    async askChat(opts) {
      const o = opts || {};
      const models = await this.models();
      if (!models.length) throw new Error("当前没有可用模型（模型清单为空）");
      const needTool = !!(o.tools && o.tools.length);
      const ok = (m) => m && (!needTool || m.supportsToolCall === true);
      const chain = [];
      const add = (id) => {
        const m = models.find((x) => x.id === id);
        if (ok(m) && !chain.some((y) => y.id === m.id)) chain.push(m);
      };
      /* hy4flash-free 是 0 积分，优先；后面两个是兜底，贵一点但稳 */
      ["hy4flash-free", "deepseek-v4.1-flash", "glm-5.3-flash"].forEach(add);
      if (!chain.length) {
        const m = models.find(ok);
        if (m) chain.push(m);
      }
      if (!chain.length) throw new Error(needTool ? "没有支持工具调用的模型" : "没有可用模型");
      let lastErr = null;
      for (const m of chain) {
        try { return await this.streamChat(m, o); } catch (e) { lastErr = e; }
      }
      throw lastErr || new Error("调用失败");
    },

    /* 一次流式调用：边收边拼正文，同时把 tool_calls 的分片按 index 拼回来 */
    async streamChat(model, o) {
      const timeout = Number(o.timeout) || 120000;
      const body = { model: model.id, messages: o.messages || [], stream: true };
      if (o.tools && o.tools.length) body.tools = o.tools;
      if (o.temperature != null) body.temperature = o.temperature;

      let text = "";
      const calls = [];
      const ac = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeout);
      try {
        const stream = cloud.llm.chat.completions.create(Object.assign({}, body, { signal: ac.signal }));
        for await (const chunk of stream) {
          const d = chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
          if (!d) continue;
          if (d.content) text += d.content;
          if (Array.isArray(d.tool_calls)) {
            d.tool_calls.forEach((tc) => {
              const i = tc.index == null ? 0 : tc.index;
              const cur = calls[i] || (calls[i] = { id: "", type: "function",
                                                    function: { name: "", arguments: "" } });
              if (tc.id) cur.id = tc.id;
              if (tc.function) {
                /* 名字一般一次给全，参数是分片，统一按 += 处理 */
                if (tc.function.name) cur.function.name += tc.function.name;
                if (tc.function.arguments) cur.function.arguments += tc.function.arguments;
              }
            });
          }
        }
      } finally {
        clearTimeout(timer);
      }
      /* SDK 遇到 abort 是静默 return 的，所以超时要自己记一个标志 */
      if (timedOut) throw new Error("等太久没回（" + Math.round(timeout / 1000) + " 秒）");
      const toolCalls = calls.filter(Boolean);
      toolCalls.forEach((c, i) => { if (!c.id) c.id = "c" + Date.now() + "_" + i; });
      if (!text && !toolCalls.length) throw new Error("模型没有返回内容");
      return { content: text, toolCalls: toolCalls, model: model.id };
    },

    async ask(prompt, system, imageDataUrl) {
      const models = await this.models();
      if (!models.length) throw new Error("当前没有可用模型（模型清单为空）");
      // 记账解析固定用这个模型；清单里找不到就退回清单第一个（Auto）
      const want = ASK_MODEL;
      let model = models.find((m) => m.id === want && (!imageDataUrl || m.supportsImages === true)) || null;
      if (!model && imageDataUrl) {
        model = models.find((m) => m.supportsImages === true) || null;
        if (!model) throw new Error("当前没有支持看图的模型，请改用文字描述");
      }
      if (!model) model = models[0];
      const userContent = imageDataUrl
        ? [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: imageDataUrl } }
          ]
        : prompt;
      let text = "";
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 60000);
      const stream = cloud.llm.chat.completions.create({
        model: model.id,
        messages: [
          { role: "system", content: system || "你是一名中文理财助理，回答简短、只基于给定数据，不编造。" },
          { role: "user", content: userContent }
        ],
        stream: true,
        signal: ac.signal
      });
      try {
        for await (const chunk of stream) {
          const d = chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
          if (d && d.content) text += d.content;
        }
      } finally {
        clearTimeout(timer);
      }
      if (!text && ac.signal.aborted) throw new Error("等太久没回（60 秒），换个更短的说法，或稍后再试");
      return text;
    }
  };
})();
