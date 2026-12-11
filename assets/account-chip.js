/* Account link in the site header, on every page: "Sign in", or the signed-in user's initial.
   Reads the session the app already keeps in this browser (no extra library, no network). */
(function () {
  function session() {
    try {
      const s = JSON.parse(localStorage.getItem('mesuro_auth') || 'null');
      return s && s.user && s.refresh_token ? s : null;
    } catch (e) { return null; }
  }
  function render() {
    const nav = document.querySelector('.site-nav');
    if (!nav || nav.querySelector('.nav-account')) return;
    const s = session();
    const a = document.createElement('a');
    a.className = 'nav-account' + (s ? ' signed-in' : '');
    if (s) {
      const email = s.user.email || '';
      const name = (s.user.user_metadata && (s.user.user_metadata.full_name || s.user.user_metadata.name)) || email;
      a.href = '/account/';
      a.title = 'Your account (' + email + ')';
      a.setAttribute('aria-label', 'Your account');
      const av = document.createElement('span');
      av.className = 'nav-avatar';
      av.textContent = (name.trim()[0] || '?').toUpperCase();
      a.appendChild(av);
    } else {
      a.href = '/account/' + (location.pathname !== '/account/' ? '?next=' + encodeURIComponent(location.pathname) : '');
      a.textContent = 'Sign in';
      a.setAttribute('data-umami-event', 'nav_signin');
    }
    if (location.pathname === '/account/') a.setAttribute('aria-current', 'page');
    const cta = nav.querySelector('.nav-cta');
    nav.insertBefore(a, cta || null);
  }
  window.mesuroChipRefresh = function () { const o = document.querySelector('.nav-account'); if (o) o.remove(); render(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render); else render();
})();
