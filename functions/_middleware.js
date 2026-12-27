import { sha256 } from '../js/sha256.js';

let cachedPwRaw = null;
let cachedPwHash = '';

async function getPasswordHash(password) {
  if (!password) return '';
  if (cachedPwRaw === password && cachedPwHash) {
    return cachedPwHash;
  }
  const hash = await sha256(password);
  cachedPwRaw = password;
  cachedPwHash = hash;
  return hash;
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const pathname = new URL(request.url).pathname;

  // 跳过代理和边缘接口，避免缓冲或改写第三方 HTML 响应
  if (pathname.startsWith('/proxy/') || pathname.startsWith('/edge/')) {
    return await next();
  }

  const response = await next();
  const contentType = response.headers.get("content-type") || "";
  
  if (contentType.includes("text/html")) {
    let html = await response.text();
    
    // 处理普通密码
    const password = env.PASSWORD || "";
    const passwordHash = await getPasswordHash(password);
    html = html.replace('window.__ENV__.PASSWORD = "{{PASSWORD}}";', 
      `window.__ENV__.PASSWORD = "${passwordHash}";`);

    // 移除 ADMINPASSWORD 占位符
    html = html.replace('window.__ENV__.ADMINPASSWORD = "{{ADMINPASSWORD}}";',
      'window.__ENV__.ADMINPASSWORD = "";');

    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("etag");
    
    return new Response(html, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }
  
  return response;
}