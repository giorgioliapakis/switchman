import { switchman } from '@switchman/edge/next';

// Decides each visitor's variants before rendering; sets the sm_* cookies.
// "home" is rendered dynamically from cookies (app/page.tsx). "landing" uses rewrite mode:
// /landing → /sm-v/<combo>/landing, a statically generated page per variant combination.
export default switchman({
  site: process.env.SWITCHMAN_SITE || 'next-demo',
  collector: process.env.SWITCHMAN_COLLECTOR || 'http://localhost:8787',
  rewrite: ['landing'],
});

export const config = { matcher: ['/((?!_next|api|sm-v|favicon.ico|.*\\..*).*)'] };
