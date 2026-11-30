/* 云服务配置示例
 *
 * 用法：把本文件复制成 config.js，填成自己的值。
 * config.js 已经在 .gitignore 里 —— 它含发布密钥，永远不要提交。
 *
 * 取值来自你要接入的云服务控制台（WorkBuddy 云服务 / 自建同协议后端）。
 */
window.PUBLIC_CONFIG = {
  resourceId: "wbcs_你的资源ID",

  /* 你的应用域名，例如 https://your-app.example.com */
  endpoint: "https://your-app.example.com",

  /* 云服务的登录中转地址；用 WorkBuddy 云服务时保持默认即可 */
  oauthRelayBaseUrl: "https://www.workbuddy.cn/v2/as/genie-baas/oauth",

  /* 发布密钥（以 wbpk_ 开头）。它会被打进前端，所以只能当"公开标识"用，
     真正的数据隔离靠云端的行级权限（RLS），不要在这里放任何私钥。 */
  publishableKey: "wbpk_你的发布密钥"
};
