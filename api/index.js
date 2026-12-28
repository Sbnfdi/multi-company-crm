let appPromise;

export default async function handler(req, res) {
  const route = req.query?.path;
  if (typeof route !== 'string' || !route.startsWith('/')) {
    return res.status(400).json({ error: 'Invalid API route.' });
  }

  try {
    // Load lazily so startup errors become a logged JSON response instead of
    // Vercel's opaque FUNCTION_INVOCATION_FAILED page.
    appPromise ||= import('../server/index.js').then(module => module.default);
    const app = await appPromise;
    // Preserve the original query string (limit/offset/q/...): the rewrite
    // merged it into req.query alongside `path`, and dropping it silently
    // reset pagination and search to their defaults.
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(req.query || {})) {
      if (key === 'path') continue;
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item != null) params.append(key, String(item));
      }
    }
    const query = params.toString();
    req.url = `/api${route}${query ? `?${query}` : ''}`;
    return app(req, res);
  } catch (error) {
    console.error('API function startup failed', error);
    return res.status(503).json({
      error: 'The API could not start. Check this deployment’s Function Logs for the startup error.'
    });
  }
}
