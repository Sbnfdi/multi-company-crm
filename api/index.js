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
    req.url = `/api${route}`;
    return app(req, res);
  } catch (error) {
    console.error('API function startup failed', error);
    return res.status(503).json({
      error: 'The API could not start. Check this deployment’s Function Logs for the startup error.'
    });
  }
}
