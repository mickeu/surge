// Soul 签到请求捕获：把一次真实签到请求完整存下来
// 触发：App 内打开/点击签到
const KEY = "soul_sign_sample";

function pickHeaders(h) {
  const keep = {};
  for (const k in h) {
    if (/^(x-auth-token|x-auth-block|appid|app-id|user-agent|content-type|x-device|x-request-id|x-sign|sign|timestamp|nonce|x-tt-token|accept-language)$/i.test(k)) {
      keep[k] = h[k];
    }
  }
  return keep;
}

const body = $request.body || "";
const b64 = typeof body === "string" && body.length
  ? (typeof $utils !== "undefined" && $utils.base64Encode ? $utils.base64Encode(body) : "")
  : "";

const sample = {
  ts: Date.now(),
  method: $request.method,
  url: $request.url,
  headers: pickHeaders($request.headers || {}),
  bodyB64: b64,
  bodyLen: body.length || 0,
};

$persistentStore.write(JSON.stringify(sample), KEY);
$notification.post("Soul 签到", "已捕获请求", $request.method + " " + $request.url.split("?")[0]);

$done({});
