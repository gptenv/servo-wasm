import { z } from 'zod';
import { httpRequestSchema, MAX_HTTP_REQUEST_BYTES, type HttpRequest, type ServoHttpResponse } from './http-contract';
import { assertPublicHttpUrl } from './security';

type PublicHttpFetcher = {
  fetch(request: Request): Promise<Response>;
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;
const FORBIDDEN_REQUEST_HEADERS = /^(?:authorization|proxy-authorization|cookie|cookie2|x-api-key|api-key|x-auth-token|x-access-token|sign|nonce|timestamp|host|content-length|connection|transfer-encoding|accept-encoding|origin|referer)$/i;

export async function requestPageHttp(
  fetcher: PublicHttpFetcher,
  input: HttpRequest,
): Promise<ServoHttpResponse> {
  const parsedInput = httpRequestSchema.parse(input);
  let currentUrl = assertPublicHttpUrl(parsedInput.url);
  let method = parsedInput.method.toUpperCase();
  let body = parsedInput.body;
  const { followRedirects, maxDurationMs, maxResponseBytes } = parsedInput;

  for (const name of Object.keys(parsedInput.headers ?? {})) {
    if (FORBIDDEN_REQUEST_HEADERS.test(name.trim())) {
      throw new TypeError('Servo HTTP requests cannot carry ' + name + ' headers.');
    }
  }
  if (/^(?:CONNECT|TRACE|TRACK)$/i.test(method)) {
    throw new TypeError(method + ' is forbidden.');
  }
  if (body !== undefined && (method === 'GET' || method === 'HEAD')) {
    throw new TypeError(method + ' cannot carry a body.');
  }
  if (body !== undefined && new TextEncoder().encode(body).byteLength > MAX_HTTP_REQUEST_BYTES) {
    throw new RangeError('Request body exceeds 1 MiB of UTF-8.');
  }

  const headers = new Headers(parsedInput.headers ?? {});
  if (body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), maxDurationMs);
  let redirected = false;
  try {
    let response: Response | undefined;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const request = new Request(currentUrl.href, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: 'manual',
        signal: controller.signal,
      });
      response = await fetcher.fetch(request);

      const location = response.headers.get('location');
      if (!followRedirects || !REDIRECT_STATUSES.has(response.status) || !location) break;
      if (hop === MAX_REDIRECTS) {
        await response.body?.cancel();
        throw new Error('HTTP redirect limit exceeded.');
      }

      const nextUrl = assertPublicHttpUrl(new URL(location, currentUrl).href);
      if (currentUrl.protocol === 'https:' && nextUrl.protocol !== 'https:') {
        await response.body?.cancel();
        throw new Error('HTTPS-to-HTTP redirects are blocked.');
      }
      await response.body?.cancel();

      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        headers.delete('content-type');
      }
      currentUrl = nextUrl;
      redirected = true;
    }

    if (!response) throw new Error('HTTP request did not produce a response.');
    const responseHeaders = Object.fromEntries(response.headers.entries());
    const chunks: Uint8Array[] = [];
    let bodyBytes = 0;
    let truncated = false;

    if (method !== 'HEAD' && response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (bodyBytes + value.byteLength > maxResponseBytes) {
            const remaining = maxResponseBytes - bodyBytes;
            if (remaining > 0) chunks.push(value.slice(0, remaining));
            bodyBytes += Math.max(remaining, 0);
            truncated = true;
            await reader.cancel();
            break;
          }
          chunks.push(value);
          bodyBytes += value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
    }

    const bytes = new Uint8Array(bodyBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      status: response.status,
      statusText: response.statusText,
      url: response.url || currentUrl.href,
      redirected,
      headers: responseHeaders,
      bodyBytes,
      truncated,
      body: bytes,
    };
  } finally {
    clearTimeout(timer);
  }
}
