export async function readJsonResponse(response) {
  if (response.status === 304) {
    // A 304 reaching JS means the browser/WebView HTTP cache revalidated
    // but did not serve the cached body. Callers retry once uncached;
    // it must never be treated as an auth failure or empty data.
    const e = new Error('Cached response needs a fresh copy.');
    e.status = 304; e.code = 'NOT_MODIFIED';
    throw e;
  }
  const contentType=response.headers.get('content-type')||'';
  if(!contentType.toLowerCase().includes('application/json')) {
    throw new Error(`The server did not answer properly (status ${response.status}). Please try again in a moment.`);
  }
  return response.json();
}
