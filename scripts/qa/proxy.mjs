// Same-origin setup like production: /api/content/* goes to the content API, everything else to IIS.
import http from "node:http";
const [port, site, api] = process.argv.slice(2);
http.createServer((req, res) => {
  const target = new URL(req.url, req.url.startsWith("/api/content") ? api : site);
  const up = http.request(target, { method: req.method, headers: { ...req.headers, host: target.host } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on("error", () => { res.writeHead(502); res.end(); });
  req.pipe(up);
}).listen(Number(port), () => console.log(`proxy on ${port}`));
