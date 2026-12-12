// Soul 签到重放：用捕获到的请求在每天定时执行
// 触发：cron 或面板手动
const KEY = "soul_sign_sample";
const LOGKEY = "soul_sign_last";

function b64d(s) {
  if (typeof $utils !== "undefined" && $utils.base64Decode) return $utils.base64Decode(s);
  return "";
}

function report(ok, msg) {
  const line = new Date().toLocaleString("zh-CN", { hour12: false }) + "  " + (ok ? "✅" : "❌") + " " + msg;
  $persistentStore.write(line, LOGKEY);
  $notification.post("Soul 签到", ok ? "成功" : "失败", msg);
  $done({ content: line });
}

const raw = $persistentStore.read(KEY);
if (!raw) return report(false, "还没有捕获到签到请求：请先在 App 里点一次签到");

let sample;
try { sample = JSON.parse(raw); } catch (e) { return report(false, "样本损坏"); }

const ageH = (Date.now() - sample.ts) / 3600000;
if (ageH > 72) return report(false, "样本已超过 72 小时，请在 App 里重新点一次签到");

const headers = Object.assign({}, sample.headers);
const body = sample.bodyB64 ? b64d(sample.bodyB64) : "";

$httpClient.post({ url: sample.url, headers: headers, body: body || undefined }, function (err, resp, data) {
  if (err) return report(false, "网络错误：" + err);
  let j = null;
  try { j = JSON.parse(data); } catch (e) {}
  const code = j && (j.code !== undefined ? j.code : j.ec);
  const ok = code === 200 || code === 0 || (j && j.success === true);
  const msg = j ? (j.message || JSON.stringify(j).slice(0, 120)) : String(data).slice(0, 120);
  report(ok, "code=" + code + " " + msg);
});
