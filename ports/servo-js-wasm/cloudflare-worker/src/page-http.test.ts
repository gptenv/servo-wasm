import { describe, expect, it, vi } from 'vitest';
import { requestPageHttp } from './page-http';
import { httpRequestSchema } from './http-contract';

const request = (overrides: Record<string, unknown> = {}) => httpRequestSchema.parse({
  url: 'https://api.example.com/v1/status',
  ...overrides,
});

describe('requestPageHttp', () => {
  it('requests public API URLs without a browser document or CORS origin', async () => {
    const fetch = vi.fn(async () => new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const result = await requestPageHttp({ fetch }, request());

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBeInstanceOf(Request);
    expect(result.status).toBe(200);
    expect(new TextDecoder().decode(result.body)).toBe('{"ok":true}');
  });

  it('follows public redirects and reports the final URL', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, {
        status: 302,
        headers: { location: 'https://api.example.com/v2/status' },
      }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const result = await requestPageHttp({ fetch }, request());

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.redirected).toBe(true);
    expect(result.url).toBe('https://api.example.com/v2/status');
    expect(new TextDecoder().decode(result.body)).toBe('ok');
  });

  it('rejects redirects to private destinations before making another request', async () => {
    const fetch = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'http://127.0.0.1/admin' },
    }));

    await expect(requestPageHttp({ fetch }, request())).rejects.toThrow(/Private|blocked/i);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects credential-bearing and exchange-authentication headers', async () => {
    const fetch = vi.fn();
    await expect(requestPageHttp({ fetch }, request({
      headers: { 'api-key': 'not-a-real-key' },
    }))).rejects.toThrow(/cannot carry api-key/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('bounds response bodies and marks truncated results', async () => {
    const fetch = vi.fn(async () => new Response('0123456789', { status: 200 }));
    const result = await requestPageHttp({ fetch }, request({ maxResponseBytes: 4 }));

    expect(result.bodyBytes).toBe(4);
    expect(result.truncated).toBe(true);
    expect(new TextDecoder().decode(result.body)).toBe('0123');
  });

  it('blocks HTTPS downgrade redirects', async () => {
    const fetch = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: 'http://api.example.com/insecure' },
    }));

    await expect(requestPageHttp({ fetch }, request())).rejects.toThrow(/HTTPS-to-HTTP/i);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
