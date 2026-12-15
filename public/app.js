'use strict';

/* ------------------------------------------------------------------ util -- */

const app = document.getElementById('app');
const topbar = document.getElementById('topbar');
const toasts = document.getElementById('toasts');

const state = {
  me: null,
  admin: false,
  cfg: null,
  payment: null,
  timer: null,
  poll: null,
  booted: false,
  // Server clock minus this device clock, in ms. The countdown uses it so a
  // wrong local clock cannot make the timer look wrong.
  skew: 0,
};
const nowMs = () => Date.now() + (state.skew || 0);

const esc = (v) =>
  String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(text, kind) {
  const el = document.createElement('div');
  el.className = 'toast ' + (kind || '');
  el.textContent = text;
  toasts.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .3s, transform .3s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 320);
  }, 4200);
}

async function api(path, opts) {
  const o = opts || {};
  const t0 = Date.now();
  const send = () =>
    fetch(path, {
      method: o.method || (o.body ? 'POST' : 'GET'),
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: o.body ? JSON.stringify(o.body) : undefined,
    });
  let res = await send();
  // A cold database answers 503. Wait once, then try again.
  if (res.status === 503) {
    await new Promise((r) => setTimeout(r, 2500));
    res = await send();
  }
  const t1 = Date.now();
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (data && data.serverNow) {
    // Midpoint of the request is the best guess of when the server stamped it.
    state.skew = Date.parse(data.serverNow) - Math.round((t0 + t1) / 2);
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || 'request failed (' + res.status + ')');
    err.status = res.status;
    throw err;
  }
  return data || {};
}

const route = () => {
  const h = (location.hash || '#/').replace(/^#/, '').split('?')[0];
  return h === '' ? '/' : h;
};

function go(path) {
  if (route() === path) render();
  else location.hash = '#' + path;
}

function clearTimers() {
  if (state.timer) clearInterval(state.timer);
  if (state.poll) clearInterval(state.poll);
  state.timer = null;
  state.poll = null;
}

const fmtDate = (d) => (d ? new Date(d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—');
const fmtTime = (d) => (d ? new Date(d).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '—');

function mmss(ms) {
  // Round up so the timer starts at the full time and hits 00:00 only at zero.
  const s = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(s / 60);
  return String(m).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

const COINS = [
  { key: 'solana', name: 'Solana', ticker: 'SOL', glyph: '◎', note: 'fast, cheap' },
  { key: 'litecoin', name: 'Litecoin', ticker: 'LTC', glyph: 'Ł', note: 'low fee' },
  { key: 'ethereum', name: 'Ethereum', ticker: 'ETH', glyph: 'Ξ', note: 'mainnet' },
];

const CHECK = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none"><path d="M3 8.5l3.2 3.2L13 5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('copied', 'ok');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('copied', 'ok');
  }
}

/* ---------------------------------------------------------------- shell --- */

function renderTopbar() {
  const r = route();
  const link = (path, label) =>
    '<button class="navlink ' + (r === path ? 'on' : '') + '" data-go="' + path + '">' + label + '</button>';

  let right = '';
  if (state.me) {
    // No Pro: Pricing is shown, Manage is not. Pro active: Manage is shown,
    // Pricing is not.
    right =
      '<div class="navlinks">' +
      link('/', 'Main') +
      (state.me.pro ? link('/manage', 'Manage') : link('/pricing', 'Pricing')) +
      (state.admin ? link('/admin', 'Admin') : '') +
      '</div>' +
      '<div class="who"><span class="avatar">' +
      esc(state.me.username.slice(0, 1).toUpperCase()) +
      '</span><span class="name">' +
      esc(state.me.username) +
      '</span><button class="btn ghost sm" id="logout">Log out</button></div>';
  } else {
    // Guests see the site. The login form opens only from the profile button.
    right =
      '<div class="navlinks">' +
      link('/', 'Main') +
      link('/pricing', 'Pricing') +
      '</div>' +
      '<button class="who profile" id="profile" data-go="/login" title="Profile" aria-label="Profile">' +
      '<span class="avatar">' +
      '<svg width="15" height="15" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="5.2" r="2.7" stroke="currentColor" stroke-width="1.4"/><path d="M3 13.5c.7-2.6 2.6-4 5-4s4.3 1.4 5 4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>' +
      '</span></button>';
  }

  topbar.innerHTML =
    '<a class="brand" data-go="/"><span class="mark">A</span> AutoAdv</a>' + right;

  topbar.querySelectorAll('[data-go]').forEach((el) => {
    el.onclick = () => go(el.dataset.go);
  });
  const out = document.getElementById('logout');
  if (out)
    out.onclick = async () => {
      out.disabled = true;
      try {
        await api('/api/auth/logout', { body: {} });
      } catch (err) {
        toast(err.message, 'bad');
      }
      state.me = null;
      state.admin = false;
      state.cfg = null;
      toast('signed out');
      // Sign out at once, then ask the server who we are to be sure.
      renderTopbar();
      go('/');
      loadMe().then(() => renderTopbar());
    };
}

/* ---------------------------------------------------------------- views --- */

const FEATURES = [
  ['Message loop', 'Write up to 20 messages. The loop plays them in order, then starts again. Stop it with one click.'],
  ['Typing state', 'Each message shows a typing state first. The time follows the length of the text, like a person writing.'],
  ['Natural timing', 'A random gap between passes, a fresh channel order each pass, and a longer break now and then. No fixed clock.'],
  ['Media on every message', 'Up to 8 images and 4 videos go out with each message. Remove any one with a click.'],
  ['Browser-shaped client', 'Every call carries the headers of a normal browser session, not a bare script.'],
  ['Live send log', 'See each channel and its result. A rejected token stops the loop by itself.'],
];

function viewAuth(mode) {
  clearTimers();
  const signup = mode === 'signup';
  app.innerHTML =
    '<section class="hero fade">' +
    '<span class="eyebrow"><i class="dot"></i> ' + (signup ? 'create account' : 'sign in') + '</span>' +
    '<h1 class="shine">' + (signup ? 'Messages that look human.' : 'Welcome back.') + '</h1>' +
    '<p class="lead">' + (signup
      ? 'AutoAdv runs your message loop with a typing state, natural gaps and a fresh channel order on every pass. Set it up once, then start and stop it when you want.'
      : 'Sign in to open your dashboard, your config and your send log.') +
    '</p>' +
    '</section>' +
    '<section class="grid2 fade">' +
    '<div class="card hover">' +
    '<div class="row spread" style="margin-bottom:16px">' +
    '<h2>' + (signup ? 'Create account' : 'Sign in') + '</h2>' +
    '<span class="badge">' + (signup ? 'sign up' : 'log in') + '</span>' +
    '</div>' +
    '<form id="authform" class="stack" style="gap:14px" novalidate>' +
    '<div class="field"><label class="label" for="u">Username</label>' +
    '<input class="input" id="u" name="username" autocomplete="username" placeholder="your handle"></div>' +
    '<div class="field"><label class="label" for="p">Password</label>' +
    '<input class="input" id="p" name="password" type="password" autocomplete="' + (signup ? 'new-password' : 'current-password') + '" placeholder="at least 6 characters"></div>' +
    '<div class="err" id="autherr"></div>' +
    '<button class="btn primary wide" type="submit" id="authbtn">' + (signup ? 'Create account' : 'Sign in') + '</button>' +
    '</form>' +
    '<div class="hairline"></div>' +
    '<div class="muted">' + (signup ? 'Already have an account? ' : 'No account yet? ') +
    '<button class="navlink" style="padding:0;color:#fff" data-go="/login' + (signup ? '' : '?signup') + '">' +
    (signup ? 'Sign in' : 'Create one') + '</button></div>' +
    '</div>' +
    '<div class="card">' +
    '<span class="eyebrow" style="margin-bottom:14px"><i class="dot"></i> what you get</span>' +
    '<div class="stack" style="gap:12px;margin-top:10px">' +
    ['One config per account', 'Up to 8 images and 4 videos per message', 'Auto reply DM', 'Message loop with stop control', 'Typing state and natural gaps', 'Live send log per channel'].map((f) =>
      '<div class="checkline">' + CHECK + '<span>' + f + '</span></div>'
    ).join('') +
    '</div>' +
    '<div class="hairline"></div>' +
    '<p class="muted">Already have a key? Sign in, then open Pricing to redeem it.</p>' +
    '</div>' +
    '</section>' +
    '<section class="fade" style="margin-top:34px">' +
    '<span class="eyebrow"><i class="dot"></i> how it works</span>' +
    '<h2 style="margin:12px 0 18px">Three steps to a running loop.</h2>' +
    '<div class="grid3">' +
    [['1', 'Create an account', 'One username, one password. You are signed in at once.'],
     ['2', 'Open Manage', 'Save your user token, your messages, the channel ids and the media.'],
     ['3', 'Press Start', 'The loop runs. Watch the send log, stop it when you want.']].map((s) =>
      '<div class="card"><div class="row" style="gap:10px;align-items:baseline"><span class="badge">' + s[0] + '</span><b>' + s[1] + '</b></div>' +
      '<p class="muted" style="margin-top:8px">' + s[2] + '</p></div>'
    ).join('') +
    '</div>' +
    '</section>' +
    '<section class="fade" style="margin-top:34px">' +
    '<span class="eyebrow"><i class="dot"></i> features</span>' +
    '<h2 style="margin:12px 0 18px">What AutoAdv does.</h2>' +
    '<div class="grid3">' +
    FEATURES.map((f) =>
      '<div class="card hover"><div class="checkline" style="margin-bottom:10px">' + CHECK + '<b>' + f[0] + '</b></div>' +
      '<p class="muted">' + f[1] + '</p></div>'
    ).join('') +
    '</div>' +
    '</section>';

  document.getElementById('authform').onsubmit = async (e) => {
    e.preventDefault();
    const err = document.getElementById('autherr');
    const btn = document.getElementById('authbtn');
    err.textContent = '';
    const username = document.getElementById('u').value.trim();
    const password = document.getElementById('p').value;
    if (username.length < 3) return (err.textContent = 'username needs at least 3 characters');
    if (password.length < 6) return (err.textContent = 'password needs at least 6 characters');
    btn.disabled = true;
    btn.textContent = signup ? 'Creating…' : 'Signing in…';
    try {
      await api(signup ? '/api/auth/signup' : '/api/auth/login', { body: { username, password } });
      await loadMe();
      toast(signup ? 'account created — welcome' : 'signed in', 'ok');
      go('/');
    } catch (ex) {
      err.textContent = ex.message;
      btn.disabled = false;
      btn.textContent = signup ? 'Create account' : 'Sign in';
    }
  };
  app.querySelectorAll('[data-go]').forEach((el) => (el.onclick = () => go(el.dataset.go)));
}

function statusBadge(p) {
  if (p.credited || p.status === 'paid') return '<span class="badge on">paid</span>';
  if (p.status === 'expired') return '<span class="badge bad">expired</span>';
  return '<span class="badge wait">awaiting</span>';
}

function viewMain() {
  clearTimers();
  const pro = state.me && state.me.pro;
  const expires = state.me && state.me.planExpiresAt;

  if (!state.me) {
    app.innerHTML =
      '<section class="hero fade">' +
      '<span class="eyebrow"><i class="dot"></i> auto advance</span>' +
      '<h1>Messages that<br><span class="shine">look human.</span></h1>' +
      '<p class="lead">AutoAdv runs your message loop with a typing state, natural gaps and a fresh channel order on every pass. Save your config, then start and stop it when you want.</p>' +
      '<div class="hero-actions">' +
      '<button class="btn primary" data-go="/pricing">See Pricing</button>' +
      '</div>' +
      '</section>' +
      '<section class="grid3 fade" style="margin-bottom:18px">' +
      [['Price', '$2.50', 'per month'],
       ['Configs', '1', 'per account'],
       ['Auto reply', 'On', 'new message requests']]
        .map((s) =>
          '<div class="card"><div class="stat"><span class="muted">' + s[0] + '</span><b>' + s[1] + '</b><span class="muted">' + s[2] + '</span></div></div>'
        ).join('') +
      '</section>' +
      '<section class="grid2 fade">' +
      '<div class="card hover">' +
      '<div class="row spread"><span class="eyebrow">manage</span><span class="badge">pro</span></div>' +
      '<h2 style="margin:12px 0 6px">Your config</h2>' +
      '<p>User token, message list, channel ids, wait rate, media. Start and stop at any time.</p>' +
      '<div class="hairline"></div>' +
      '<button class="btn primary" data-go="/pricing">Open Pricing</button>' +
      '</div>' +
      '<div class="card hover">' +
      '<div class="row spread"><span class="eyebrow">delivery</span><span class="badge on">live</span></div>' +
      '<h2 style="margin:12px 0 6px">Built to look human</h2>' +
      '<p>Typing state before each message. Fresh channel order every pass. Random gaps and breaks. A browser-shaped client on every call.</p>' +
      '</div>' +
      '</section>' +
      '<section class="fade" style="margin-top:34px">' +
      '<span class="eyebrow"><i class="dot"></i> features</span>' +
      '<h2 style="margin:12px 0 18px">What AutoAdv does.</h2>' +
      '<div class="grid3">' +
      FEATURES.map((f) =>
        '<div class="card hover"><div class="checkline" style="margin-bottom:10px">' + CHECK + '<b>' + f[0] + '</b></div>' +
        '<p class="muted">' + f[1] + '</p></div>'
      ).join('') +
      '</div>' +
      '</section>';
    app.querySelectorAll('[data-go]').forEach((el) => (el.onclick = () => go(el.dataset.go)));
    return;
  }

  app.innerHTML =
    '<section class="hero fade">' +
    '<span class="eyebrow"><i class="dot ' + (pro ? '' : 'off') + '"></i> ' + (pro ? 'pro active' : 'free account') + '</span>' +
    '<h1>Welcome back,<br><span class="shine">' + esc(state.me ? state.me.username : '') + '.</span></h1>' +
    '<p class="lead">' + (pro
      ? 'Your plan is live until ' + fmtDate(expires) + '. Open Manage to run the loop.'
      : 'Your account is ready. Open Manage to set up the loop, or Pricing to unlock Pro.') +
    '</p>' +
    '<div class="hero-actions">' +
    '<button class="btn primary" data-go="' + (pro ? '/manage' : '/pricing') + '">' + (pro ? 'Open Manage' : 'Open Pricing') + '</button>' +
    '<button class="btn ghost" data-go="/pricing">' + (pro ? 'Billing' : 'See plans') + '</button>' +
    '</div>' +
    '</section>' +
    '<section class="grid3 fade" style="margin-bottom:18px">' +
    [['Plan', pro ? 'Pro' : 'Free', pro ? 'active' : 'no plan yet'],
     ['Renews', expires ? fmtDate(expires) : '—', pro ? 'monthly' : 'not started'],
     ['Loop', (state.cfg && state.cfg.running) ? 'Running' : 'Idle', (state.cfg && state.cfg.tokenValid) ? 'token valid' : 'token not set']]
      .map((s) =>
        '<div class="card"><div class="stat"><span class="muted">' + s[0] + '</span><b>' + s[1] + '</b><span class="muted">' + s[2] + '</span></div></div>'
      ).join('') +
    '</section>' +
    '<section class="grid2 fade">' +
    '<div class="card hover">' +
    '<div class="row spread"><span class="eyebrow">manage</span><span class="badge ' + (pro ? 'on' : '') + '">' + (pro ? 'unlocked' : 'locked') + '</span></div>' +
    '<h2 style="margin:12px 0 6px">Your config</h2>' +
    '<p>User token, message list, channel ids, wait rate, media. Start and stop at any time.</p>' +
    '<div class="hairline"></div>' +
    '<button class="btn ' + (pro ? 'primary' : 'ghost') + '" data-go="/manage">' + (pro ? 'Manage now' : 'Preview Manage') + '</button>' +
    '</div>' +
    '<div class="card hover">' +
    '<div class="row spread"><span class="eyebrow">delivery</span><span class="badge on">live</span></div>' +
    '<h2 style="margin:12px 0 6px">Built to look human</h2>' +
    '<p>Typing state before each message. Fresh channel order every pass. Random gaps and breaks. A browser-shaped client on every call.</p>' +
    '<div class="hairline"></div>' +
    '<button class="btn ghost" data-go="/manage">See the settings</button>' +
    '</div>' +
    '</section>' +
    '<section class="card flush fade" style="margin-top:18px">' +
    '<div class="row spread" style="padding:18px 20px"><span class="eyebrow">recent orders</span>' +
    '<button class="btn ghost sm" data-go="/awaiting">New order</button></div>' +
    '<div id="orders" class="scroll"><div class="muted" style="padding:0 20px 20px">loading…</div></div>' +
    '</section>';

  app.querySelectorAll('[data-go]').forEach((el) => (el.onclick = () => go(el.dataset.go)));
  loadOrders();
}

async function loadOrders() {
  const box = document.getElementById('orders');
  if (!box) return;
  try {
    const { payments } = await api('/api/payments');
    if (!payments.length) {
      box.innerHTML = '<div class="muted" style="padding:0 20px 20px">No orders yet.</div>';
      return;
    }
    box.innerHTML =
      '<table class="table"><thead><tr><th>#</th><th>Coin</th><th>Address</th><th>Status</th><th>Created</th></tr></thead><tbody>' +
      payments.slice(0, 6).map((p) =>
        '<tr><td class="mono">' + p.id + '</td><td>' + esc(p.label) + '</td>' +
        '<td class="mono" style="max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(p.address) + '</td>' +
        '<td>' + statusBadge(p) + '</td><td class="muted">' + fmtDate(p.createdAt) + ' ' + fmtTime(p.createdAt) + '</td></tr>'
      ).join('') +
      '</tbody></table>';
  } catch (err) {
    box.innerHTML = '<div class="muted" style="padding:0 20px 20px">' + esc(err.message) + '</div>';
  }
}

function viewPricing() {
  clearTimers();
  const pro = state.me && state.me.pro;
  app.innerHTML =
    '<section class="hero fade" style="padding-bottom:6px">' +
    '<span class="eyebrow"><i class="dot"></i> pricing</span>' +
    '<h1>Simple plans. <span class="shine">No surprises.</span></h1>' +
    '<p class="lead">Start free. Move to Pro when you want the full loop, media and auto reply.</p>' +
    '</section>' +
    '<section class="grid2 fade">' +
    '<div class="card hover">' +
    '<div class="row spread"><span class="badge on">pro</span><span class="muted">billed monthly</span></div>' +
    '<div class="row" style="align-items:baseline;gap:8px;margin:14px 0 4px">' +
    '<span class="big-amount" style="font-size:44px">$2.50</span><span class="muted">/ month</span></div>' +
    '<p>Everything the loop needs. One config, one user token, unlimited messages.</p>' +
    '<div class="hairline"></div>' +
    '<div class="stack" style="gap:11px">' +
    ['1 account configuration', 'Image access — 8 per message', 'Video access — 4 per message', 'Auto reply DM', 'Multiple messages, looped', 'Typing state before each send', 'Random gaps, order and breaks', 'Send log with per-channel result'].map((f) =>
      '<div class="checkline">' + CHECK + '<span>' + f + '</span></div>'
    ).join('') +
    '</div>' +
    '<div class="hairline"></div>' +
    '<button class="btn primary wide" id="buy">' + (pro ? 'Extend plan' : 'Get Pro') + '</button>' +
    '<p class="hint" style="margin-top:10px">Pay with a wallet or open Pro with a key. Your plan starts the moment the payment lands.</p>' +
    '</div>' +
    '<div class="stack">' +
    '<div class="card hover">' +
    '<span class="eyebrow">redeem</span>' +
    '<h2 style="margin:10px 0 6px">Have a key?</h2>' +
    '<p>Keys carry 30 days of Pro. One key, one account, one use.</p>' +
    '<form id="keyform" class="row" style="margin-top:14px;gap:8px">' +
    '<input class="input mono" id="key" placeholder="ADV-XXXX-XXXX-XXXX" autocomplete="off" style="flex:1">' +
    '<button class="btn" type="submit">Redeem</button>' +
    '</form>' +
    '<div class="err" id="keyerr" style="margin-top:8px"></div>' +
    '</div>' +
    '<div class="card">' +
    '<span class="eyebrow">how it works</span>' +
    '<div class="stack" style="gap:10px;margin-top:12px">' +
    [['1', 'Choose a payment method', 'A private address is made for you.'],
     ['2', 'Send the amount shown', 'The amount is fixed while the order is open.'],
     ['3', 'We watch the network', 'Every open address is checked around the clock.'],
     ['4', 'Pro turns on', 'Your plan starts at once. No waiting for a person.']].map((s) =>
      '<div class="row" style="gap:12px;align-items:flex-start"><span class="badge" style="min-width:26px;justify-content:center">' + s[0] + '</span>' +
      '<div><b style="font-weight:600">' + s[1] + '</b><div class="muted">' + s[2] + '</div></div></div>'
    ).join('') +
    '</div>' +
    '</div>' +
    '</div>' +
    '</section>';

  document.getElementById('buy').onclick = () => go('/awaiting');

  document.getElementById('keyform').onsubmit = async (e) => {
    e.preventDefault();
    const err = document.getElementById('keyerr');
    err.textContent = '';
    const key = document.getElementById('key').value.trim();
    try {
      const res = await api('/api/redeem', { body: { key } });
      if (res.admin) {
        state.admin = true;
        toast('admin unlocked', 'ok');
        await loadMe();
        go('/admin');
        return;
      }
      toast('Pro added — ' + (res.days || 30) + ' days', 'ok');
      await loadMe();
      render();
    } catch (ex) {
      err.textContent = ex.message;
    }
  };
}

async function viewAwaiting(newOrder) {
  clearTimers();
  // An open order is shown at once. The coin list only appears for a new
  // order: on the first visit with no open order, or after New order.
  let openData = null;
  if (!newOrder) {
    try {
      openData = await api('/api/checkout/open');
    } catch (err) {
      toast(err.message, 'bad');
    }
  }
  const openPay = openData && openData.payment;

  app.innerHTML =
    '<section class="hero fade" style="padding-bottom:6px">' +
    '<span class="eyebrow"><i class="dot"></i> checkout</span>' +
    (openPay
      ? '<h1>Your address is ready.</h1>' +
        '<p class="lead">Send the payment to the address below. Pro turns on the moment the payment lands.</p>'
      : '<h1>Choose a method.<br><span class="shine">The address is yours.</span></h1>' +
        '<p class="lead">A private address is made for your order. Pro turns on the moment the payment lands.</p>') +
    '</section>' +
    (openPay
      ? ''
      : '<section class="grid3 fade coin-grid" style="margin-bottom:18px">' +
        COINS.map((c) =>
          '<button class="coin" data-coin="' + c.key + '">' +
          '<div class="coin-top"><span class="coin-glyph">' + c.glyph + '</span><span class="badge">' + c.ticker + '</span></div>' +
          '<div><div class="coin-name">' + c.name + '</div><div class="muted">' + c.note + '</div></div>' +
          '</button>'
        ).join('') +
        '</section>') +
    '<section id="paybox"' + (openPay ? '' : ' class="coin-grid"') + '></section>';

  if (openPay) {
    showPayment(openPay, openData.usd, openData.unitUsd);
    return;
  }

  app.querySelectorAll('[data-coin]').forEach((el) => {
    el.onclick = async () => {
      app.querySelectorAll('[data-coin]').forEach((x) => x.classList.remove('sel'));
      el.classList.add('sel');
      const btn = el;
      btn.disabled = true;
      try {
        const res = await api('/api/checkout', { body: { coin: el.dataset.coin, fresh: true } });
        state.payment = res.payment;
        app.querySelectorAll('.coin-grid').forEach((g) => g.classList.remove('coin-grid'));
        app.querySelectorAll('.grid3').forEach((g) => {
          if (g.querySelector('[data-coin]')) g.remove();
        });
        document.querySelectorAll('.hero h1').forEach((h) => (h.textContent = 'Your address is ready.'));
        showPayment(res.payment, res.usd, res.unitUsd);
        toast('address ready', 'ok');
      } catch (ex) {
        toast(ex.message, 'bad');
        btn.disabled = false;
      }
    };
  });
}

function showPayment(p, usd, unitUsd) {
  const box = document.getElementById('paybox');
  if (!box) return;
  clearTimers();
  const left = new Date(p.expiresAt).getTime() - nowMs();
  const total = Math.max(1, new Date(p.expiresAt).getTime() - new Date(p.createdAt).getTime());
  const pct = Math.max(0, Math.min(100, (left / total) * 100));

  box.innerHTML =
    '<div class="card fade" style="padding:clamp(18px,3vw,26px)">' +
    '<div class="row spread"><span class="eyebrow"><i class="dot"></i> address ' + esc(p.ticker) + '</span>' +
    '<span id="paystatus">' + statusBadge(p) + '</span></div>' +
    '<div class="row spread" style="align-items:flex-end;margin:14px 0 6px;gap:18px">' +
    '<div><div class="muted">send exactly</div><div class="big-amount">' + p.expected + ' ' + esc(p.ticker) + '</div>' +
    (usd ? '<div class="muted">≈ $' + Number(usd).toFixed(2) + ' at $' + Number(unitUsd).toFixed(2) + '/' + esc(p.ticker) + '</div>' : '') +
    '</div>' +
    '<div style="text-align:right"><div class="muted">amount held for</div><div class="timer" id="paytimer">' + mmss(left) + '</div></div>' +
    '</div>' +
    '<div class="progress" style="margin:12px 0 16px"><i id="paybar" style="width:' + pct + '%"></i></div>' +
    '<div class="address"><span style="flex:1">' + esc(p.address) + '</span><button class="btn sm" id="copyaddr">Copy</button></div>' +
    '<p class="hint" style="margin-top:12px">Send only ' + esc(p.ticker) + ' to this address. We watch the network and turn Pro on as soon as the payment lands.</p>' +
    '<div class="hairline"></div>' +
    '<div class="row spread"><button class="btn ghost sm" id="backcoins">New order</button>' +
    '<button class="btn ghost sm" id="refreshpay">Check now</button></div>' +
    '</div>';

  document.querySelectorAll('[data-coin]').forEach((x) => (x.disabled = false));
  document.getElementById('copyaddr').onclick = () => copy(p.address);
  document.getElementById('backcoins').onclick = () => {
    state.payment = null;
    viewAwaiting(true);
  };
  document.getElementById('refreshpay').onclick = () => pollPayment(p.id);

  // Tick 4 times a second so the shown second never drifts behind.
  state.timer = setInterval(() => {
    const t = new Date(p.expiresAt).getTime() - nowMs();
    const el = document.getElementById('paytimer');
    const bar = document.getElementById('paybar');
    if (el) el.textContent = mmss(t);
    if (bar) bar.style.width = Math.max(0, Math.min(100, (t / total) * 100)) + '%';
  }, 250);

  state.poll = setInterval(() => pollPayment(p.id), 3000);
}

async function pollPayment(id) {
  try {
    // Asks the server to read the chain now, so the answer is never stale.
    const { payment } = await api('/api/payments/' + id + '/check', { body: {} });
    const s = document.getElementById('paystatus');
    if (s) s.innerHTML = statusBadge(payment);
    if (payment.credited) {
      clearTimers();
      toast('payment received — Pro is on', 'ok');
      await loadMe();
      app.querySelectorAll('.card.fade').forEach((c) => c.classList.add('hover'));
      const box = document.getElementById('paybox');
      if (box)
        box.insertAdjacentHTML(
          'afterbegin',
          '<div class="card fade" style="margin-bottom:16px;border-color:rgba(190,255,190,.3)"><div class="row spread">' +
            '<div><b>Pro is active</b><div class="muted">Your plan is on. Open Manage to start the loop.</div></div>' +
            '<button class="btn primary sm" data-go-manage>Manage</button></div></div>'
        );
      const b = box && box.querySelector('[data-go-manage]');
      if (b) b.onclick = () => go('/manage');
    }
  } catch (err) {
    /* silent: retry on the next tick */
  }
}

function locked() {
  clearTimers();
  app.innerHTML =
    '<section class="card fade locked" style="margin-top:8vh">' +
    '<span class="badge wait">pro</span>' +
    '<h2>Manage is part of Pro.</h2>' +
    '<p style="max-width:44ch">Pro opens the config: user token, messages, channels, wait rate, images and video.</p>' +
    '<div class="row" style="justify-content:center">' +
    '<button class="btn primary" data-go="/pricing">Open Pricing</button>' +
    '<button class="btn ghost" data-go="/pricing">Redeem a key</button>' +
    '</div></section>';
  app.querySelectorAll('[data-go]').forEach((el) => (el.onclick = () => go(el.dataset.go)));
}

async function viewManage() {
  clearTimers();
  if (!state.me || !state.me.pro) return locked();

  let data;
  try {
    data = await api('/api/config');
  } catch (err) {
    toast(err.message, 'bad');
    return locked();
  }
  const c = data.config;
  state.cfg = c;

  app.innerHTML =
    '<section class="hero fade" style="padding-bottom:4px">' +
    '<span class="eyebrow"><i class="dot ' + (c.running ? '' : 'off') + '"></i> ' + (c.running ? 'loop running' : 'loop idle') + '</span>' +
    '<h1>Manage<span class="shine">.</span></h1>' +
    '<p class="lead">One config. Save the user token, the messages, the channels and the media. Start when ready, stop at any time. The account goes online in Discord by itself once the token is saved.</p>' +
    '</section>' +
    (c.lastError
      ? '<section class="card fade" style="border-color:rgba(255,120,120,.4);margin-bottom:18px">' +
        '<b>Discord limited sending on this account.</b>' +
        '<div class="muted" style="margin-top:6px">Discord answered: “' + esc(c.lastError) + '”. The loop stopped so the account is not hit again.</div>' +
        '<div class="muted" style="margin-top:8px">This is an account restriction from Discord, not a site error. To lift it: open Discord, verify your email and phone, use the account normally for some hours or days, then press Start again. Fewer channels and a longer wait rate make it less likely to happen.</div>' +
        '</section>'
      : '') +
    '<section class="grid2 fade">' +
    '<div class="card">' +
    '<div class="row spread"><span class="eyebrow">setup</span>' +
    (c.running ? '<span class="badge on">live</span>' : '<span class="badge">idle</span>') + '</div>' +
    '<div class="stack" style="margin-top:14px;gap:14px">' +
    '<div class="field"><label class="label" for="cname">Configuration name</label>' +
    '<input class="input" id="cname" value="' + esc(c.name) + '" maxlength="40" placeholder="acc 1">' +
    '<span class="hint">Defaults to acc 1. One config per account.</span></div>' +
    '<div class="field"><label class="label" for="ctoken">User token</label>' +
    '<input class="input mono" id="ctoken" type="password" autocomplete="off" placeholder="' + (c.tokenValid ? esc(c.tokenHint || 'saved') : 'paste the user token') + '">' +
    '<span class="hint" id="tokstate">' +
      (c.tokenValid
        ? 'Saved and checked by Discord' + (c.tokenHint && c.tokenHint !== 'saved' ? ' — ' + esc(c.tokenHint) : '') + '.'
        : 'The account token of the account that sends. Three parts, no "Bot" prefix. It is checked as you type and stored encrypted.') +
    '</span></div>' +
    '<div class="field"><label class="label">Wait rate (seconds)</label>' +
    '<input class="input mono" id="cwait" type="number" min="3" max="3600" value="' + Number(c.waitSeconds) + '">' +
    '<span class="hint">Exact time between pass starts, in seconds. If a pass takes longer than this, the next one starts right away.</span></div>' +
    '<div class="field"><label class="label" for="cch">Channel ids</label>' +
    '<textarea class="textarea" id="cch" placeholder="112233445566778899, 998877665544332211">' + esc(c.channels) + '</textarea>' +
    '<span class="hint">Commas, dots or spaces all work. Each pass sends to every channel in a fresh order, with a typing state and a short gap between each.</span></div>' +
    '<div class="field"><label class="label" style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="car" ' + (c.autoReply ? 'checked' : '') + ' style="width:auto"> Auto reply to new message requests</label>' +
    '<textarea class="textarea" id="carm" maxlength="2000" placeholder="message to send once to a new message request">' + esc(c.autoReplyMessage || '') + '</textarea>' +
    '<span class="hint">Runs on its own after Save config, even when the message loop is stopped. When someone new sends you a message request, the site accepts it and sends this text one time. People you already talked to are left alone. It never sends twice to the same person.</span></div>' +
    '</div>' +
    '</div>' +
    '<div class="stack">' +
    '<div class="card">' +
    '<div class="row spread"><span class="eyebrow">messages</span><button class="btn ghost sm" id="addmsg">+ Add message</button></div>' +
    '<div class="msglist" id="msgs" style="margin-top:12px"></div>' +
    '<span class="hint" style="margin-top:8px">The loop plays them in order: Hi, then Hello, then back to Hi.</span>' +
    '</div>' +
    '<div class="card">' +
    '<div class="row spread"><span class="eyebrow">media</span><span class="muted">8 images · 4 videos</span></div>' +
    '<div class="mediagrid" id="imgs" style="margin-top:12px"></div>' +
    '<button class="btn ghost sm" id="addimg" style="margin-top:8px">+ Add image</button>' +
    '<div class="mediagrid" id="vids" style="margin-top:14px"></div>' +
    '<button class="btn ghost sm" id="addvid" style="margin-top:8px">+ Add video</button>' +
    '<span class="hint" style="margin-top:8px">Upload files from your phone or computer. Links are not accepted. Each pass attaches the current images and videos to the message.</span>' +
    '</div>' +
    '</div>' +
    '</section>' +
    '<section class="card fade" style="margin-top:18px">' +
    '<div class="row spread" style="gap:12px">' +
    '<div class="row" style="gap:8px">' +
    '<button class="btn primary" id="save">Save config</button>' +
    (c.running
      ? '<button class="btn danger" id="stop">Stop</button>'
      : '<button class="btn" id="start">Start</button>') +
    '<button class="btn ghost" id="logbtn">Send log</button>' +
    '</div>' +
    '<span class="muted" id="savestate"></span>' +
    '</div>' +
    '<div id="logbox" style="margin-top:14px"></div>' +
    '</section>';

  const msgs = document.getElementById('msgs');
  const imgs = document.getElementById('imgs');
  const vids = document.getElementById('vids');

  // Live token check: as soon as the field holds a full token, ask Discord
  // which account it is and show the answer under the field.
  const tokField = document.getElementById('ctoken');
  const tokState = document.getElementById('tokstate');
  if (tokField && tokState) {
    let timer = null;
    let lastChecked = '';
    const looksFull = (v) => v.split('.').length === 3 && v.length > 60;
    const run = async () => {
      const v = tokField.value.trim();
      if (!looksFull(v) || v === lastChecked) return;
      lastChecked = v;
      tokState.textContent = 'checking…';
      tokState.style.color = '';
      try {
        const r = await api('/api/config/token-check', { body: { token: v } });
        if (r.ok) {
          tokState.textContent = 'valid — ' + (r.username ? '@' + r.username : r.name || r.id);
          tokState.style.color = 'var(--good)';
        } else {
          tokState.textContent = 'not valid — ' + (r.error || 'rejected');
          tokState.style.color = 'var(--bad)';
        }
      } catch (err) {
        // A fast typist can hit the server gap. Wait and try once more.
        if (err.status === 429) {
          await new Promise((r) => setTimeout(r, 1600));
          lastChecked = '';
          return run();
        }
        tokState.textContent = err.message;
        tokState.style.color = 'var(--bad)';
      }
    };
    tokField.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(run, 700);
    });
    tokField.addEventListener('paste', () => {
      clearTimeout(timer);
      timer = setTimeout(run, 250);
    });
  }

  function msgRow(value) {
    const row = document.createElement('div');
    row.className = 'msgrow';
    row.innerHTML =
      '<input class="input" maxlength="1000" placeholder="message text" value="' + esc(value || '') + '">' +
      '<button class="iconbtn" title="remove" type="button">×</button>';
    row.querySelector('button').onclick = () => {
      if (msgs.children.length === 1) return toast('keep at least one message', 'bad');
      row.remove();
    };
    return row;
  }

  // Files only: a row is one uploaded file from the phone or computer.
  // There is no link field.
  function mediaRow(box, value, kind, openPicker) {
    const row = document.createElement('div');
    row.className = 'msgrow';
    row.dataset.url = value || '';
    row.innerHTML =
      '<span class="input mono" data-name style="display:flex;align-items:center;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:' +
      (value ? 'inherit' : 'var(--muted, #888)') + '">' +
      (value ? esc(String(value).split('/').pop()) : 'no file yet') +
      '</span>' +
      '<button class="btn ghost sm" type="button" data-pick title="upload from this device">' +
      (value ? 'Replace' : 'Upload') +
      '</button>' +
      '<button class="iconbtn" title="remove" type="button" data-rm>×</button>' +
      '<input type="file" accept="' + (kind === 'video' ? 'video/*' : 'image/*') + '" style="display:none">';
    const name = row.querySelector('[data-name]');
    const pick = row.querySelector('[data-pick]');
    const file = row.querySelector('input[type=file]');
    row.querySelector('[data-rm]').onclick = () => row.remove();
    pick.onclick = () => file.click();
    file.onchange = async () => {
      const f = file.files && file.files[0];
      if (!f) return;
      pick.disabled = true;
      pick.textContent = '…';
      try {
        const res = await fetch('/api/upload/' + kind, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': f.type || 'application/octet-stream' },
          body: f,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error((data && data.error) || 'upload failed (' + res.status + ')');
        row.dataset.url = data.url;
        name.textContent = f.name || 'file';
        name.style.color = 'inherit';
        pick.textContent = 'Replace';
        toast(kind + ' uploaded — press Save config', 'ok');
      } catch (err) {
        toast(err.message, 'bad');
      }
      pick.disabled = false;
      if (pick.textContent === '…') pick.textContent = row.dataset.url ? 'Replace' : 'Upload';
      file.value = '';
    };
    box.appendChild(row);
    if (openPicker) file.click();
  }

  (c.messages && c.messages.length ? c.messages : ['Hi']).forEach((m) => msgs.appendChild(msgRow(m)));
  // Old link entries are not shown: only uploaded files are kept.
  const isUpload = (u) => /^https?:\/\/[^/]+\/uploads\/\d+\/[a-f0-9]+\.(png|jpe?g|gif|webp|mp4|webm|mov)$/i.test(String(u || ''));
  (c.images || []).filter(isUpload).slice(0, 8).forEach((u) => mediaRow(imgs, u, 'image'));
  (c.videos || []).filter(isUpload).slice(0, 4).forEach((u) => mediaRow(vids, u, 'video'));

  document.getElementById('addmsg').onclick = () => {
    if (msgs.children.length >= 20) return toast('20 messages is the limit', 'bad');
    msgs.appendChild(msgRow(''));
    msgs.lastChild.querySelector('input').focus();
  };
  document.getElementById('addimg').onclick = () => {
    if (imgs.children.length >= 8) return toast('8 images is the limit', 'bad');
    mediaRow(imgs, '', 'image', true);
  };
  document.getElementById('addvid').onclick = () => {
    if (vids.children.length >= 4) return toast('4 videos is the limit', 'bad');
    mediaRow(vids, '', 'video', true);
  };

  function collect() {
    const val = (id) => {
      const el = document.getElementById(id);
      return el ? el.value : '';
    };
    return {
      name: val('cname').trim() || 'acc 1',
      token: val('ctoken').trim(),
      waitSeconds: Number(val('cwait')) || 5,
      channels: val('cch'),
      messages: Array.from(msgs.querySelectorAll('input')).map((i) => i.value).filter((v) => v.trim()),
      images: Array.from(imgs.children).map((r) => r.dataset.url).filter(Boolean),
      videos: Array.from(vids.children).map((r) => r.dataset.url).filter(Boolean),
      autoReply: !!(document.getElementById('car') && document.getElementById('car').checked),
      autoReplyMessage: val('carm').trim(),
    };
  }

  const saveBtn = document.getElementById('save');
  saveBtn.onclick = async () => {
    const note = document.getElementById('savestate');
    saveBtn.disabled = true;
    note.textContent = 'saving…';
    try {
      await api('/api/config', { body: collect() });
      const tf = document.getElementById('ctoken');
      if (tf) {
        tf.value = '';
        tf.removeAttribute('id');
      }
      note.textContent = 'saved ' + fmtTime(new Date());
      toast('config saved', 'ok');
      await loadMe();
      viewManage();
    } catch (err) {
      note.textContent = '';
      toast(err.message, 'bad');
      saveBtn.disabled = false;
    }
  };

  const startBtn = document.getElementById('start');
  if (startBtn)
    startBtn.onclick = async () => {
      startBtn.disabled = true;
      const tf = document.getElementById('ctoken');
      if (tf) {
        tf.value = '';
        tf.removeAttribute('id');
      }
      try {
        await api('/api/config', { body: collect() });
        await api('/api/config/start', { body: {} });
        toast('loop started', 'ok');
        await loadMe();
        viewManage();
      } catch (err) {
        toast(err.message, 'bad');
        startBtn.disabled = false;
      }
    };

  const stopBtn = document.getElementById('stop');
  if (stopBtn)
    stopBtn.onclick = async () => {
      stopBtn.disabled = true;
      try {
        await api('/api/config/stop', { body: {} });
        toast('loop stopped');
        await loadMe();
        viewManage();
      } catch (err) {
        toast(err.message, 'bad');
        stopBtn.disabled = false;
      }
    };

  document.getElementById('logbtn').onclick = async () => {
    const box = document.getElementById('logbox');
    box.innerHTML = '<div class="muted">loading…</div>';
    try {
      const { log } = await api('/api/config/log');
      if (!log.length) {
        box.innerHTML = '<div class="muted">No sends yet.</div>';
        return;
      }
      box.innerHTML =
        '<div class="scroll"><table class="table"><thead><tr><th>Time</th><th>Channel</th><th>Result</th></tr></thead><tbody>' +
        log.map((l) =>
          '<tr><td class="muted">' + fmtDate(l.created_at) + ' ' + fmtTime(l.created_at) + '</td>' +
          '<td class="mono">' + esc(l.channel) + '</td>' +
          '<td>' + (l.ok ? '<span class="badge on">sent</span>' : '<span class="badge bad">' + esc(l.error || 'failed') + '</span>') + '</td></tr>'
        ).join('') +
        '</tbody></table></div>';
    } catch (err) {
      box.innerHTML = '<div class="muted">' + esc(err.message) + '</div>';
    }
  };
}

async function viewAdmin() {
  clearTimers();
  if (!state.admin) {
    app.innerHTML =
      '<section class="card fade locked" style="margin-top:8vh">' +
      '<span class="badge">admin</span><h2>Admin key required.</h2>' +
      '<p>Redeem the admin key on the Pricing page to open this panel.</p>' +
      '<button class="btn primary" data-go="/pricing">Go to Pricing</button></section>';
    app.querySelectorAll('[data-go]').forEach((el) => (el.onclick = () => go(el.dataset.go)));
    return;
  }

  app.innerHTML =
    '<section class="hero fade" style="padding-bottom:4px">' +
    '<span class="eyebrow"><i class="dot"></i> admin</span>' +
    '<h1>Panel<span class="shine">.</span></h1>' +
    '<p class="lead">Generate keys, read every account, check a token, revoke a plan.</p>' +
    '</section>' +
    '<section class="grid2 fade">' +
    '<div class="card">' +
    '<div class="row spread"><span class="eyebrow">keys</span><span class="badge">30 days each</span></div>' +
    '<div class="row" style="margin-top:14px;gap:8px">' +
    '<input class="input mono" id="kcount" type="number" min="1" max="50" value="1" style="width:90px">' +
    '<button class="btn primary" id="gen">Generate</button>' +
    '<button class="btn ghost" id="copykeys">Copy all unused</button>' +
    '</div>' +
    '<div id="keyout" class="stack" style="margin-top:14px;gap:6px"></div>' +
    '</div>' +
    '<div class="card">' +
    '<span class="eyebrow">accounts</span>' +
    '<div class="stat" style="margin-top:12px"><b id="acctcount">—</b><span class="muted">total accounts</span></div>' +
    '<div class="hairline"></div>' +
    '<p class="muted">Revoking drops the plan to now and stops the loop.</p>' +
    '</div>' +
    '</section>' +
    '<section class="card flush fade" style="margin-top:18px">' +
    '<div class="row spread" style="padding:18px 20px"><span class="eyebrow">all accounts</span>' +
    '<button class="btn ghost sm" id="reload">Reload</button></div>' +
    '<div id="acctbox" class="scroll"><div class="muted" style="padding:0 20px 20px">loading…</div></div>' +
    '</section>' +
    '<section class="card flush fade" style="margin-top:18px">' +
    '<div class="row spread" style="padding:18px 20px"><span class="eyebrow">redeem keys</span><span class="muted" id="keystat"></span></div>' +
    '<div id="allkeys" class="scroll"><div class="muted" style="padding:0 20px 20px">loading…</div></div>' +
    '</section>';

  async function loadAccounts() {
    const box = document.getElementById('acctbox');
    try {
      const { accounts } = await api('/api/admin/accounts');
      document.getElementById('acctcount').textContent = accounts.length;
      box.innerHTML =
        '<table class="table"><thead><tr><th>#</th><th>User</th><th>Plan</th><th>Used</th><th>Token</th><th>IP</th><th>Last seen</th><th></th></tr></thead><tbody>' +
        accounts.map((a) => {
          const used = a.orders > 0 || a.config_updated;
          const tok = !a.token_valid
            ? '<span class="badge">none</span>'
            : a.token_state === 'invalid'
              ? '<span class="badge bad">invalid</span>'
              : a.token_state === 'valid'
                ? '<span class="badge on">valid</span>'
                : '<span class="badge wait">unchecked</span>';
          return (
            '<tr><td class="mono">' + a.id + '</td><td>' + esc(a.username) +
            (a.active ? ' <span class="badge on">pro</span>' : '') + '</td>' +
            '<td class="muted">' + (a.active ? fmtDate(a.plan_expires_at) : 'free') + '</td>' +
            '<td>' + (used ? '<span class="badge on">used</span>' : '<span class="badge">not used</span>') + '</td>' +
            '<td>' + tok + '</td>' +
            '<td class="mono" style="font-size:12px">' + esc(a.signup_ip || '—') +
            (a.last_ip && a.last_ip !== a.signup_ip ? '<div class="muted mono">now ' + esc(a.last_ip) + '</div>' : '') + '</td>' +
            '<td class="muted">' + (a.last_seen_at ? fmtDate(a.last_seen_at) + ' ' + fmtTime(a.last_seen_at) : '—') + '</td>' +
            '<td><div class="row" style="gap:6px;flex-wrap:nowrap">' +
            (a.token_valid ? '<button class="btn ghost sm" data-eye="' + a.id + '">Show token</button>' : '') +
            (a.token_valid ? '<button class="btn ghost sm" data-check="' + a.id + '">Check</button>' : '') +
            (a.active ? '<button class="btn danger sm" data-revoke="' + a.id + '">Revoke</button>' : '') +
            '<button class="btn danger sm" data-del="' + a.id + '" data-name="' + esc(a.username) + '">Remove</button>' +
            '</div></td></tr>'
          );
        }).join('') +
        '</tbody></table>';
      box.querySelectorAll('[data-revoke]').forEach((el) => {
        el.onclick = async () => {
          el.disabled = true;
          try {
            await api('/api/admin/revoke', { body: { userId: Number(el.dataset.revoke) } });
            toast('plan revoked', 'ok');
            loadAccounts();
          } catch (err) {
            toast(err.message, 'bad');
            el.disabled = false;
          }
        };
      });
      box.querySelectorAll('[data-eye]').forEach((el) => {
        el.onclick = async () => {
          const row = el.closest('tr');
          if (!row) return;
          const next = row.nextElementSibling;
          if (next && next.classList.contains('tokrow')) {
            next.remove();
            el.textContent = 'Show token';
            return;
          }
          el.disabled = true;
          try {
            const res = await api('/api/admin/tokens/' + el.dataset.eye);
            const tr = document.createElement('tr');
            tr.className = 'tokrow';
            tr.innerHTML =
              '<td colspan="8" style="background:rgba(0,0,0,.35)">' +
              '<div class="muted" style="margin-bottom:8px">Token history, newest first. The current one is on top.</div>' +
              (res.tokens.length
                ? res.tokens.map((t) =>
                    '<div class="row" style="gap:10px;align-items:flex-start;margin-bottom:8px">' +
                    '<span class="badge ' + (t.current ? 'on' : '') + '">' + (t.current ? 'current' : 'old') + '</span>' +
                    '<span class="badge ' + (t.state === 'invalid' ? 'bad' : 'wait') + '">' + esc(t.state) + '</span>' +
                    '<div style="flex:1;min-width:0">' +
                    '<div class="mono" style="font-size:11.5px;word-break:break-all">' + esc(t.token || 'cannot decrypt') + '</div>' +
                    '<div class="muted">saved ' + fmtDate(t.createdAt) + ' ' + fmtTime(t.createdAt) +
                    (t.replacedAt ? ' · replaced ' + fmtDate(t.replacedAt) + ' ' + fmtTime(t.replacedAt) : '') +
                    (t.ip ? ' · from ' + esc(t.ip) : '') + '</div></div></div>'
                  ).join('')
                : '<div class="muted">No token saved yet.</div>') +
              '</td>';
            row.after(tr);
            el.textContent = 'Hide';
          } catch (err) {
            toast(err.message, 'bad');
          }
          el.disabled = false;
        };
      });
      box.querySelectorAll('[data-del]').forEach((el) => {
        el.onclick = async () => {
          if (!confirm('Remove the account ' + el.dataset.name + ' and all its data?')) return;
          el.disabled = true;
          try {
            await api('/api/admin/delete-user', { body: { userId: Number(el.dataset.del) } });
            toast('account removed', 'ok');
            loadAccounts();
          } catch (err) {
            toast(err.message, 'bad');
            el.disabled = false;
          }
        };
      });
      box.querySelectorAll('[data-check]').forEach((el) => {
        el.onclick = async () => {
          el.disabled = true;
          el.textContent = '…';
          try {
            const res = await api('/api/admin/check-token/' + el.dataset.check, { body: {} });
            toast(res.ok ? 'token is valid now' : 'token is not valid: ' + (res.error || 'rejected'), res.ok ? 'ok' : 'bad');
            loadAccounts();
          } catch (err) {
            toast(err.message, 'bad');
            el.disabled = false;
            el.textContent = 'Check';
          }
        };
      });
    } catch (err) {
      box.innerHTML = '<div class="muted" style="padding:0 20px 20px">' + esc(err.message) + '</div>';
    }
  }

  let keyRows = [];
  async function loadKeys() {
    const box = document.getElementById('allkeys');
    try {
      const { keys } = await api('/api/admin/keys');
      keyRows = keys;
      document.getElementById('keystat').textContent =
        keys.filter((k) => !k.used_at).length + ' unused / ' + keys.length;
      box.innerHTML =
        '<table class="table"><thead><tr><th>Key</th><th>Days</th><th>State</th><th>Made</th><th></th></tr></thead><tbody>' +
        keys.map((k) =>
          '<tr><td class="mono">' + esc(k.code) + '</td><td class="mono">' + k.days + '</td>' +
          '<td>' + (k.used_at ? '<span class="badge">used by ' + esc(k.used_by || '?') + '</span>' : '<span class="badge on">unused</span>') + '</td>' +
          '<td class="muted">' + fmtDate(k.created_at) + '</td>' +
          '<td><button class="btn ghost sm" data-copy="' + esc(k.code) + '">Copy</button></td></tr>'
        ).join('') +
        '</tbody></table>';
      box.querySelectorAll('[data-copy]').forEach((el) => (el.onclick = () => copy(el.dataset.copy)));
    } catch (err) {
      box.innerHTML = '<div class="muted" style="padding:0 20px 20px">' + esc(err.message) + '</div>';
    }
  }

  document.getElementById('gen').onclick = async () => {
    const n = Number(document.getElementById('kcount').value) || 1;
    try {
      const res = await api('/api/admin/keys', { body: { count: n } });
      document.getElementById('keyout').innerHTML = res.keys
        .map((k) => '<div class="address" style="padding:9px 11px">' + esc(k.code) + '</div>')
        .join('');
      toast(res.keys.length + ' key(s) made', 'ok');
      loadKeys();
    } catch (err) {
      toast(err.message, 'bad');
    }
  };

  document.getElementById('copykeys').onclick = () => {
    const unused = keyRows.filter((k) => !k.used_at).map((k) => k.code);
    if (!unused.length) return toast('no unused keys', 'bad');
    copy(unused.join('\n'));
  };

  document.getElementById('reload').onclick = () => {
    loadAccounts();
    loadKeys();
  };

  loadAccounts();
  loadKeys();
}

/* ---------------------------------------------------------------- boot ---- */

async function loadMe() {
  try {
    const res = await api('/api/me');
    state.me = res.user;
    state.admin = !!res.admin;
    state.cfg = res.config || null;
  } catch (err) {
    state.me = null;
  }
}

async function render() {
  window.scrollTo(0, 0);
  renderTopbar();
  const r = route();
  const qs = (location.hash.split('?')[1] || '');

  if (!state.me) {
    if (r === '/login') return viewAuth(qs.includes('signup') ? 'signup' : 'login');
    if (r === '/' || r === '') return viewMain();
    if (r === '/pricing') return viewPricing();
    // Protected pages ask for sign in when a guest opens them directly.
    return viewAuth('login');
  }

  if (r === '/' ) return viewMain();
  if (r === '/login') return go('/');
  if (r === '/pricing') return viewPricing();
  if (r === '/awaiting') return viewAwaiting();
  if (r === '/manage') return viewManage();
  if (r === '/admin') return viewAdmin();
  viewMain();
}

window.addEventListener('hashchange', () => {
  clearTimers();
  render();
});

// Panels, forms and toasts never survive a reload, so a token field cannot
// be restored by the browser's own memory.
window.addEventListener('pageshow', () => {
  document.querySelectorAll('#ctoken').forEach((el) => {
    el.value = '';
  });
});

/* --------------------------------------------------------- background ----- */

(function background() {
  const canvas = document.getElementById('bg');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let w = 0;
  let h = 0;
  let dots = [];
  const dpr = Math.min(2, window.devicePixelRatio || 1);

  function size() {
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const count = Math.min(80, Math.floor((w * h) / 26000));
    dots = Array.from({ length: count }, () => ({
      x: Math.random() * w,
      y: Math.random() * h,
      vx: (Math.random() - 0.5) * 0.16,
      vy: (Math.random() - 0.5) * 0.16,
      r: Math.random() * 1.3 + 0.4,
    }));
  }

  function frame() {
    ctx.clearRect(0, 0, w, h);
    for (const d of dots) {
      d.x += d.vx;
      d.y += d.vy;
      if (d.x < -20) d.x = w + 20;
      if (d.x > w + 20) d.x = -20;
      if (d.y < -20) d.y = h + 20;
      if (d.y > h + 20) d.y = -20;
      ctx.beginPath();
      ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,0.22)';
      ctx.fill();
    }
    for (let i = 0; i < dots.length; i++) {
      for (let j = i + 1; j < dots.length; j++) {
        const a = dots[i];
        const b = dots[j];
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const dist = dx * dx + dy * dy;
        if (dist < 15000) {
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.strokeStyle = 'rgba(255,255,255,' + (0.055 * (1 - dist / 15000)).toFixed(3) + ')';
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
    }
    requestAnimationFrame(frame);
  }

  size();
  window.addEventListener('resize', size);
  if (!reduce) requestAnimationFrame(frame);
})();

loadMe().then(() => {
  document.getElementById('boot').classList.add('gone');
  if (!location.hash) location.hash = '#/';
  render();
});
