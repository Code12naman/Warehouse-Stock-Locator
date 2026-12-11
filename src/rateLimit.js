  function createRateLimiter({ limit, windowMs }) {
  const attempts = new Map();
  let nextCleanup = 0;

  return (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    if (now >= nextCleanup) {
      for (const [address, entry] of attempts) {
        if (now >= entry.resetAt) attempts.delete(address);
      }
      nextCleanup = now + windowMs;
    }
    let entry = attempts.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      attempts.set(ip, entry);
    }
    if (entry.count >= limit) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ error: 'Too many attempts. Try again shortly.' });
    }
    entry.count += 1;
    return next();
  };
}

module.exports = { createRateLimiter };
