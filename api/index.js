import app from '../server/index.js';

export default function handler(req, res) {
  const route = req.query?.path;
  if (typeof route !== 'string' || !route.startsWith('/')) {
    return res.status(400).json({ error: 'Invalid API route.' });
  }

  // Vercel rewrites /api/* here; restore the original Express pathname.
  req.url = `/api${route}`;
  return app(req, res);
}
