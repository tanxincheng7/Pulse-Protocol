// Entry point — boots the orchestrator. All real work lives in src/core/*.
import { boot } from './core/boot.js';

boot().catch((err) => {
  // boot() already handles its own fatal path; this is a last-resort net.
  if (!window.__fatal) window.__fatal = err && err.message ? err.message : String(err);
  if (window.__G && typeof window.__G.reportError === 'function') {
    window.__G.reportError('fatal', window.__fatal, { detail: err && err.stack });
  }
});
