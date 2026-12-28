import { initializeApp }
    from "https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js";
import { getAuth, createUserWithEmailAndPassword,
         signInWithEmailAndPassword, signOut, onAuthStateChanged,
         setPersistence, browserLocalPersistence, browserSessionPersistence,
         reauthenticateWithCredential, EmailAuthProvider }
    from "https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js";
import { getFirestore, doc, getDoc, setDoc, collection, getDocs,
         runTransaction, writeBatch, deleteDoc,
         initializeFirestore, persistentLocalCache, persistentMultipleTabManager }
    from "https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js";
import { initializeAppCheck, ReCaptchaV3Provider }
    from "https://www.gstatic.com/firebasejs/11.4.0/firebase-app-check.js";

/* ================================================================
   FIREBASE SETUP
   ================================================================ */
const firebaseConfig = {
    apiKey:            "AIzaSyA6UtSUqHH4oIqGFVQRxNo9sE2kY-tT_6E",
    authDomain:        "medlablcuquiz.firebaseapp.com",
    projectId:         "medlablcuquiz",
    storageBucket:     "medlablcuquiz.firebasestorage.app",
    messagingSenderId: "216644964020",
    appId:             "1:216644964020:web:2c07580eafdde4bd6991e1"
};
const fbApp  = initializeApp(firebaseConfig);
const fbAuth = getAuth(fbApp);
const fbDb   = initializeFirestore(fbApp, {
    localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() })
});

/* ================================================================
   APP CHECK — Only registered domains can call Firebase APIs.
   FIX: Wrapped in try/catch. If the domain is not registered in
   Firebase Console → App Check, or if reCAPTCHA is blocked by a
   mobile browser, initializeAppCheck throws synchronously and was
   crashing the entire module — causing ALL Firebase calls to fail
   and showing "No internet connection" even with full 4G signal.
   ACTION REQUIRED: Register medlabsolve.com in Firebase Console
   → App Check → Apps to fully enforce domain protection.
   ================================================================ */
/*let appCheck = null;
try {
    appCheck = initializeAppCheck(fbApp, {
        provider: new ReCaptchaV3Provider(
            '6Lft35AsAAAAAFrThcPtW0rT84_EmYQ7spngIFRk'
        ),
        isTokenAutoRefreshEnabled: true
    });
} catch (e) {
    // App Check unavailable — Firebase Auth + Firestore still work.
}*/

/* ================================================================
   CONSTANTS
   ================================================================ */
const QUIZ_URL = 'https://medlabsolve.com';

const BADGE_DATA = {
    "Chemical Pathologist":  "🧪",
    "Histopathologist":      "🥼",
    "Hematologist":          "🩸",
    "Microbiologist":        "🔬",
    "Laboratory Management": "🛡️"
};

/* ================================================================
   SECURITY — LIMITS & VALIDATION
   FIX: Input length caps prevent oversized data being stored in
   Firestore. Character whitelist on username prevents injection
   of special characters into HTML contexts and onclick strings.
   ================================================================ */
const LIMITS = {
    USERNAME_MIN:  3,
    USERNAME_MAX:  20,
    PASSWORD_MIN:  6,
    HINT_MAX:      80,
    MSG_MAX:       300,
    AVATAR_MAX:    51200,   // 50 KB base64 cap
    SCORE_MAX:     500,     // raise if you ever exceed 500 questions in one quiz
    TOPIC_MAX:     100,
};
// Only letters, digits and underscore — no quotes, HTML chars or spaces.
// This whitelist is the primary defence against onclick-string injection.
const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;

/* ================================================================
   SECURITY — HTML SANITISER
   FIX: Every piece of Firestore data that goes into innerHTML must
   pass through esc(). This converts the five dangerous HTML chars
   into their entity equivalents, blocking XSS completely.
   Usage: element.innerHTML = '<b>' + esc(userValue) + '</b>';
   ================================================================ */
function esc(val) {
    return String(val == null ? '' : val)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/* ================================================================
   SECURITY — SAFE AVATAR RENDERER
   FIX: Previously avatar was concatenated directly into innerHTML
   e.g. '<img src="' + d.avatar + '">' — an avatar value of
   '" onerror="alert(1)' would execute JS.
   Now we use createElement + setAttribute so the browser treats
   the value as data, never as markup.
   ================================================================ */
function makeAvatarEl(avatar, sizePx) {
    // FIX #7: only accept data-URI images or single emoji/short strings.
    // Rejects http/https tracking pixels and javascript: URIs.
    const isDataImage  = typeof avatar === 'string' && avatar.startsWith('data:image/');
    const isShortEmoji = typeof avatar === 'string' && avatar.length <= 10;
    const useImage     = isDataImage;

    if (useImage) {
        const img = document.createElement('img');
        img.className = 'avatar-img';
        if (sizePx) {
            img.style.width        = sizePx + 'px';
            img.style.height       = sizePx + 'px';
            img.style.borderRadius = '50%';
        }
        img.setAttribute('src', avatar);   // setAttribute is XSS-safe
        img.alt = 'avatar';
        return img;
    }
    const span = document.createElement('span');
    // Fall back to emoji avatar or default — textContent never parses HTML
    span.textContent = (isShortEmoji && avatar) ? avatar : '👤';
    if (sizePx) span.style.fontSize = Math.round(sizePx * 0.65) + 'px';
    return span;
}

/* ================================================================
   SECURITY — LOGIN RATE LIMITER (client-side, sessionStorage-backed)
   FIX #3: Storing state in sessionStorage instead of a plain object
   means a page reload no longer resets the lockout — the attacker
   must close the entire tab (ending the session) to escape it.
   Firebase Auth also throttles server-side; this adds an earlier gate.
   ================================================================ */
function _loginState() {
    try {
        return JSON.parse(sessionStorage.getItem('_mls_login') || '{}');
    } catch { return {}; }
}
function _saveLoginState(state) {
    try { sessionStorage.setItem('_mls_login', JSON.stringify(state)); } catch { /* ignore */ }
}
function loginAllowed() {
    const now   = Date.now();
    const state = _loginState();
    if (now < (state.lockedUntil || 0)) {
        const secs = Math.ceil((state.lockedUntil - now) / 1000);
        showToast('Too many attempts. Wait ' + secs + 's before trying again.', 'error', 4000);
        return false;
    }
    return true;
}
function loginFailed() {
    const state = _loginState();
    state.count = (state.count || 0) + 1;
    if (state.count >= 5) {
        state.lockedUntil = Date.now() + 30000;
        state.count = 0;
    }
    _saveLoginState(state);
}
function loginSucceeded() { _saveLoginState({}); }

/* ================================================================
   STATE
   ================================================================ */
let quizData   = [];
let authMode   = 'login';
let customImg  = null;
let currentQ   = [];
let qIdx       = 0;
let score      = 0;
let timer      = null;
let mistakes   = [];
let currentCat = '';
let currentSub = '';
let currentSsc = '';
let toastTimer = null;
// FIX: guards against a registration/observer race — see fbRegister and
// onAuthStateChanged for the full explanation.
let skipAuthObserver = false;
// FIX: guards against concurrent fbRegister() calls — see fbRegister for
// the full explanation of why double-submits were breaking registration.
let registering = false;

/* ================================================================
   INIT — load questions, restore theme
   FIX: Removed console.log that leaked question bank size to
   anyone with DevTools open.
   ================================================================ */
async function init() {
    const theme = localStorage.getItem('medlab_theme') || 'light';
    document.documentElement.setAttribute('data-theme', theme);
    document.getElementById('theme-icon').innerText = theme === 'dark' ? '☀️' : '🌙';

    try {
        const res = await fetch('questions.json');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        quizData = await res.json();
        // FIX: no console.log — don't advertise internal info
    } catch (e) {
        alert('Could not load quiz questions. Make sure questions.json is in the same folder.');
    }
}
init();

/* ================================================================
   ONLINE / OFFLINE LISTENER
   Shows a persistent toast when the device loses or regains
   connectivity, preventing confusing mid-session errors.
   ================================================================ */
/* ================================================================
   ONLINE / OFFLINE LISTENER
   FIX: navigator.onLine and the 'offline' event are UNRELIABLE on
   Android. Chrome fires 'offline' briefly during WiFi→4G handoffs,
   and navigator.onLine can return false even with full 4G signal.
   We use a debounced version (500 ms) so a momentary handoff doesn't
   show an error, and we only show the banner — we never block actions
   based on this signal alone.
   ================================================================ */
let _offlineTimer = null;
window.addEventListener('offline', function () {
    _offlineTimer = setTimeout(function () {
        // Only show if still offline after 500 ms (not a brief handoff)
        if (!navigator.onLine) {
            showToast('📶 No internet detected. Some actions may fail.', 'error', 5000);
        }
    }, 500);
});
window.addEventListener('online', function () {
    clearTimeout(_offlineTimer);
    showToast('✅ Back online!', 'success', 3000);
});

/* ================================================================
   THEME
   ================================================================ */
function toggleTheme() {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('medlab_theme', next);
    document.getElementById('theme-icon').innerText = next === 'dark' ? '☀️' : '🌙';
}

/* ================================================================
   TOAST
   ================================================================ */
function showToast(msg, type, duration) {
    type     = type     || 'error';
    duration = duration || 3000;
    const toast = document.getElementById('toast');
    if (!toast) return;
    if (toastTimer) clearTimeout(toastTimer);
    toast.className = '';
    toast.innerText = msg;          // innerText is safe — no parsing
    void toast.offsetWidth;
    toast.classList.add('show', 'toast-' + type);
    toastTimer = setTimeout(function() { toast.classList.remove('show'); }, duration);
}

/* ================================================================
   HIDE ALL SCREENS
   ================================================================ */
function hideAll() {
    clearInterval(timer);
    ['auth-s','main-s','sub-s','game-s','res-s','lead-s','share-s','trophy-s','settings-s','admin-s']
        .forEach(function(id) { document.getElementById(id).classList.add('hidden'); });
}

/* ================================================================
   AUTH UI
   ================================================================ */
function setAuthMode(mode) {
    authMode = mode;
    document.getElementById('reg-extra').classList.add('hidden');
    document.getElementById('forgot-extra').classList.add('hidden');
    document.getElementById('p-in').classList.remove('hidden');
    document.getElementById('btn-login').classList.add('hidden');
    document.getElementById('btn-reg').classList.remove('hidden');
    document.getElementById('btn-forgot').classList.remove('hidden');
    document.getElementById('auth-msg').innerText = '';

    if (mode === 'register') {
        document.getElementById('auth-msg').innerText      = 'Create your account';
        document.getElementById('auth-main-btn').innerText = 'Register';
        document.getElementById('reg-extra').classList.remove('hidden');
        document.getElementById('btn-reg').classList.add('hidden');
        document.getElementById('btn-login').classList.remove('hidden');
    } else if (mode === 'forgot') {
        document.getElementById('auth-msg').innerText      = 'Recover your password';
        document.getElementById('auth-main-btn').innerText = 'Recover';
        document.getElementById('p-in').classList.add('hidden');
        document.getElementById('forgot-extra').classList.remove('hidden');
        document.getElementById('btn-forgot').classList.add('hidden');
        document.getElementById('btn-login').classList.remove('hidden');
    } else {
        document.getElementById('auth-msg').innerText      = 'Login to track your trophies';
        document.getElementById('auth-main-btn').innerText = 'Enter';
        document.getElementById('btn-login').classList.add('hidden');
    }
}

function handleAuth() {
    if (authMode === 'login')    { fbLogin();    return; }
    if (authMode === 'register') { fbRegister(); return; }
    if (authMode === 'forgot')   { fbForgot();   return; }
}

/* ================================================================
   LOGIN LOADER
   ================================================================ */
function showLoginLoader(callback) {
    const loader   = document.getElementById('login-loader');
    const textEl   = document.getElementById('loader-text');
    const barEl    = document.getElementById('loader-bar');
    const messages = ['Verifying credentials…','Loading your stats…','Fetching leaderboard…','Almost there…'];
    const newBar   = barEl.cloneNode(true);
    barEl.parentNode.replaceChild(newBar, barEl);

    let idx = 0;
    textEl.innerText = messages[0];
    const iv = setInterval(function() {
        idx = (idx + 1) % messages.length;
        textEl.innerText = messages[idx];
    }, 380);

    loader.classList.remove('hidden', 'fade-out');
    setTimeout(function() {
        clearInterval(iv);
        textEl.innerText = 'Welcome! ✅';
        loader.classList.add('fade-out');
        setTimeout(function() {
            loader.classList.add('hidden');
            callback();
        }, 500);
    }, 1800);
}

/* ================================================================
   IMAGE UPLOAD
   FIX 1: Added MIME-type check — only accept image/* files.
   FIX 2: Added size guard — reject files > 2 MB before processing.
   FIX 3: Avatar base64 result is capped at LIMITS.AVATAR_MAX
          before being stored, matching the Firestore rule.
   ================================================================ */
function toggleCustomFile() {
    const isCustom = document.getElementById('avatar-in').value === 'custom';
    document.getElementById('file-reg').classList.toggle('hidden', !isCustom);
}

function handleImageUpload(input, previewId) {
    const file = input.files[0];
    if (!file) return;

    // FIX: validate MIME type
    if (!file.type.startsWith('image/')) {
        showToast('Please upload an image file.', 'error');
        input.value = '';
        return;
    }
    // FIX: reject oversized files before reading (2 MB raw ≈ ~50 KB after resize)
    if (file.size > 2 * 1024 * 1024) {
        showToast('Image must be under 2 MB.', 'error');
        input.value = '';
        return;
    }

    const reader = new FileReader();
    reader.onload = function(e) {
        const img = new Image();
        img.src = e.target.result;
        img.onload = function() {
            const canvas = document.createElement('canvas');
            const scale  = Math.min(1, 150 / img.width);
            canvas.width  = img.width  * scale;
            canvas.height = img.height * scale;
            canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
            const result = canvas.toDataURL('image/jpeg', 0.7);

            // FIX: enforce size cap after encoding
            if (result.length > LIMITS.AVATAR_MAX) {
                showToast('Image is too large after processing. Try a smaller image.', 'error');
                input.value = '';
                return;
            }
            customImg = result;
            const preview = document.getElementById(previewId);
            preview.setAttribute('src', customImg);  // FIX: setAttribute not src=
            preview.classList.remove('hidden');
        };
    };
    reader.readAsDataURL(file);
}

/* ================================================================
   NAVIGATION
   ================================================================ */
function showMain() { fbShowMain(); }
function backToMain() { showMain(); }

function showSubMenu(cat) {
    currentCat = cat;
    hideAll();
    document.getElementById('sub-s').classList.remove('hidden');
    document.getElementById('sub-title').innerText = cat;   // innerText — safe

    const list = document.getElementById('sub-list-dynamic');
    list.innerHTML = '';
    var subs = Array.from(new Set(quizData.filter(function(q) { return q.c === cat; }).map(function(q) { return q.sc; })));
    subs.forEach(function(sub) {
        const item  = document.createElement('div');
        item.className = 'sub-item';
        // FIX: Build with DOM methods — sub comes from local questions.json
        // but defence-in-depth means we never concat it into innerHTML directly.
        const titleDiv  = document.createElement('div');
        titleDiv.className = 'sub-item-title';
        const subSpan   = document.createElement('span');
        subSpan.textContent = sub;
        const arrowSpan = document.createElement('span');
        arrowSpan.textContent = '➔';
        titleDiv.appendChild(subSpan);
        titleDiv.appendChild(arrowSpan);
        item.appendChild(titleDiv);
        item.onclick = function() { showSubSubMenu(cat, sub); };
        list.appendChild(item);
    });
}

function showSubSubMenu(cat, sub) {
    currentSub = sub;
    hideAll();
    document.getElementById('sub-s').classList.remove('hidden');
    document.getElementById('sub-title').innerText = cat + ' › ' + sub;  // innerText — safe

    const list = document.getElementById('sub-list-dynamic');
    list.innerHTML = '';
    var sscs = Array.from(new Set(quizData.filter(function(q) { return q.c === cat && q.sc === sub; }).map(function(q) { return q.ssc; })));
    const d = window.userDoc || {};

    sscs.forEach(function(ssc) {
        const total    = quizData.filter(function(q) { return q.ssc === ssc; }).length;
        const mastered = (d.mastery && d.mastery[ssc]) ? d.mastery[ssc].length : 0;
        const pct      = total > 0 ? Math.round((mastered / total) * 100) : 0;
        const item     = document.createElement('div');
        item.className = 'sub-item';
        // FIX: Use DOM methods — pct is a number (safe), ssc from local JSON
        item.innerHTML =
            '<div class="sub-item-title">' +
                '<span>' + esc(ssc) + '</span>' +
                '<span style="color:var(--accent);font-size:0.85rem;">' + pct + '%</span>' +
            '</div>' +
            '<div class="progress-container" style="margin-top:8px;">' +
                '<div class="progress-fill" style="width:' + pct + '%;"></div>' +
            '</div>';
        item.onclick = function() { startQuiz(cat, sub, ssc); };
        list.appendChild(item);
    });

    const back = document.createElement('button');
    back.className = 'btn secondary sm';
    back.style.marginTop = '4px';
    back.textContent = '← Back to ' + cat;   // textContent — safe
    back.onclick = function() { showSubMenu(cat); };
    list.appendChild(back);
}

/* ================================================================
   GAME ENGINE
   ================================================================ */
function startQuiz(cat, sub, ssc) {
    currentCat = cat; currentSub = sub; currentSsc = ssc;
    // FIX #14: Fisher-Yates produces a truly uniform shuffle.
    // Array.sort(Math.random-0.5) is statistically biased — earlier
    // elements are more likely to stay near their original position.
    const pool = quizData.filter(function(q) { return q.c === cat && q.sc === sub && q.ssc === ssc; });
    for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    currentQ = pool;
    if (currentQ.length === 0) { alert('No questions found for this topic.'); return; }
    qIdx = 0; score = 0; mistakes = [];
    hideAll();
    document.getElementById('game-s').classList.remove('hidden');
    showQ();
}

function showQ() {
    clearInterval(timer);
    const q = currentQ[qIdx];
    document.getElementById('q-text').innerText     = q.q;    // innerText — safe
    document.getElementById('game-stats').innerText = 'Q ' + (qIdx + 1) + ' / ' + currentQ.length;
    document.getElementById('game-progress').style.width = ((qIdx / currentQ.length) * 100) + '%';

    const opts = document.getElementById('opt-container');
    opts.innerHTML = '';
    opts.dataset.locked = '';   // FIX: unlock options for the new question
    q.o.forEach(function(o) {
        const b = document.createElement('button');
        b.className = 'btn secondary animate-pop';
        b.textContent = o;                      // FIX: textContent not innerText — safe
        b.onclick   = function() { handleAnswer(o, b); };
        opts.appendChild(b);
    });

    const timeVal = parseInt(document.getElementById('diff-select').value);
    const timerEl = document.getElementById('timer-disp');
    if (timeVal > 0) {
        var t = timeVal;
        timerEl.innerText = t + 's';
        timer = setInterval(function() {
            t--;
            timerEl.innerText = t + 's';
            if (t <= 0) handleAnswer(null, null);
        }, 1000);
    } else {
        timerEl.innerText = '🧘 ∞';
    }
}

/* ================================================================
   ANSWER FEEDBACK
   FIX: Previously the app scored the answer and silently jumped to
   the next question with zero visual confirmation of what was
   marked right or wrong — there was no way to tell, in the moment,
   whether the option you tapped was actually registered as correct.
   Now, on answering: all option buttons lock, the option matching
   q.a is highlighted green, and (if different) the one you picked
   is highlighted red — so the "correct" answer is always visibly
   confirmed against the question data before moving on. If you ever
   see the green highlight land on an option that clearly isn't the
   right answer, that's a sign the question's data (questions.json)
   has a typo/mismatch for that item, not a scoring-logic bug.
   ================================================================ */
function handleAnswer(o, btnEl) {
    clearInterval(timer);

    const opts = document.getElementById('opt-container');
    if (opts.dataset.locked === '1') return;   // FIX: ignore double-clicks/late timer fires
    opts.dataset.locked = '1';

    const q         = currentQ[qIdx];
    const isZen     = parseInt(document.getElementById('diff-select').value) === 0;
    const isCorrect = (o === q.a);

    if (isCorrect) {
        if (!isZen) { score++; updateMastery(q); }
    } else {
        mistakes.push({ q: q.q, a: q.a, given: o, ex: q.ex || null });
    }

    Array.from(opts.children).forEach(function(btn) {
        btn.disabled = true;
        if (btn.textContent === q.a) {
            btn.style.background   = 'var(--success, #22c55e)';
            btn.style.borderColor  = 'var(--success, #22c55e)';
            btn.style.color        = '#fff';
        } else if (btn === btnEl) {
            btn.style.background   = 'var(--danger, #ef4444)';
            btn.style.borderColor  = 'var(--danger, #ef4444)';
            btn.style.color        = '#fff';
        }
    });

    qIdx++;
    setTimeout(function() {
        if (qIdx < currentQ.length) { showQ(); } else { endQuiz(); }
    }, isCorrect ? 700 : 1400);
}

function endQuiz() {
    clearInterval(timer);
    hideAll();
    document.getElementById('res-s').classList.remove('hidden');

    const total    = currentQ.length;
    const answered = score + mistakes.length;
    const skipped  = total - answered;
    var fullyCompleted = false;

    if (answered === 0) {
        document.getElementById('res-score').innerText = '—';
        document.getElementById('res-sub').innerText   = 'No questions were answered.';
        document.getElementById('mistake-list').innerHTML = '<p style="text-align:center;color:var(--muted);padding:10px;">Start answering questions to see your results here.</p>';
        return;
    }

    const isZen = parseInt(document.getElementById('diff-select').value) === 0;
    if (isZen) {
        document.getElementById('res-score').innerText = '🧘';
        document.getElementById('res-sub').innerText   = 'Zen Practice — ' + answered + ' of ' + total + ' completed · Not scored';
    } else {
        document.getElementById('res-score').innerText = score + ' / ' + total;
        fullyCompleted = (answered === total);
        var msg = '';
        if (fullyCompleted) {
            msg = score === total ? 'Perfect Score! 🎉' : score >= Math.ceil(total * 0.7) ? 'Great work! 👏' : 'Keep practising! 💪';
        } else {
            msg = answered + ' of ' + total + ' answered · ' + skipped + ' skipped';
        }
        document.getElementById('res-sub').innerText = msg;
        fbSaveHighScore(score, total);   // FIX: pass total so server can validate
        fbCheckChallengeResult(score);
    }

    const list = document.getElementById('mistake-list');
    list.innerHTML = '';
    if (mistakes.length === 0 && fullyCompleted) {
        list.innerHTML = '<p style="text-align:center;padding:10px;">No mistakes — flawless! 🏆</p>';
    } else {
        mistakes.forEach(function(m) {
            const div = document.createElement('div');
            div.className = 'mistake-item';
            // FIX: m.q and m.a come from local questions.json — still esc() for
            // defence-in-depth in case the JSON file is ever tampered with.
            div.innerHTML = '<span>' + esc(m.q) + '</span><br><b>✅ ' + esc(m.a) + '</b>' +
                            (m.ex ? '<div class="explanation">' + esc(m.ex) + '</div>' : '');
            list.appendChild(div);
        });
    }
}

function finishAndReturn() { showSubSubMenu(currentCat, currentSub); }

/* ================================================================
   MASTERY WRAPPER
   ================================================================ */
function updateMastery(q) { fbUpdateMastery(q); }

/* ================================================================
   SCREEN WRAPPERS
   ================================================================ */
function showLeaderboard() { fbShowLeaderboard(); }
function showTrophies()    { fbShowTrophies(); }
function updateSettings()  { fbUpdateSettings(); }
function resetData()       { fbResetData(); }

function showSettings() {
    hideAll();
    document.getElementById('settings-s').classList.remove('hidden');
    const d = window.userDoc || {};
    if (d.avatar && d.avatar.length <= 10) {
        const sel = document.getElementById('set-avatar');
        for (var i = 0; i < sel.options.length; i++) {
            if (sel.options[i].value === d.avatar) { sel.value = d.avatar; break; }
        }
    }
}

/* ================================================================
   SHARE & INVITE
   ================================================================ */
function showShare() {
    hideAll();
    document.getElementById('share-s').classList.remove('hidden');
    const d    = window.userDoc || {};
    const code = d.inviteCode || '——';
    document.getElementById('invite-code-display').innerText = code;    // safe
    document.getElementById('share-link-display').innerText  = QUIZ_URL; // safe
    fbLoadChallenges();
}

function copyInviteCode() {
    const code = document.getElementById('invite-code-display').innerText;
    if (!code || code === '——') { showToast('No invite code yet.', 'error'); return; }
    const text = 'Join me on Med Lab Quiz! Use my invite code: ' + code + '\nPlay here: ' + QUIZ_URL;
    navigator.clipboard.writeText(text)
        .then(function() { showToast('Invite message copied! 📋', 'success'); })
        .catch(function() { showToast('Your code is: ' + code + '\n' + QUIZ_URL, 'info', 6000); });
}

function copyQuizLink() {
    navigator.clipboard.writeText(QUIZ_URL)
        .then(function() { showToast('Quiz link copied! 📋', 'success'); })
        .catch(function() { showToast('Link: ' + QUIZ_URL, 'info', 6000); });
}

function nativeShare() {
    if (navigator.share) {
        navigator.share({ title: 'Med Lab Quiz — NIMELSSA LCU', text: 'Practice MCQs with me! 🧪', url: QUIZ_URL })
            .catch(function() { copyQuizLink(); });
    } else {
        copyQuizLink();
    }
}

function shareScore() {
    const scoreText = document.getElementById('res-score').innerText;
    const d         = window.userDoc || {};
    const rank      = d.high >= 20 ? '💎 Diamond' : d.high >= 10 ? '🥇 Gold' : d.high >= 5 ? '🥈 Silver' : d.high > 0 ? '🥉 Bronze' : '🎯 Unranked';
    const topic     = currentSsc || currentSub || currentCat || 'MedLab';
    const text      = '🧪 Med Lab Quiz — NIMELSSA LCU\nI scored ' + scoreText + ' on ' + topic + '!\n' + rank + ' | 🔥 ' + (d.streak || 0) + ' day streak\nChallenge me → ' + QUIZ_URL;

    if (navigator.share) {
        navigator.share({ title: 'My Med Lab Score', text: text, url: QUIZ_URL })
            .catch(function() {
                navigator.clipboard.writeText(text)
                    .then(function() { showToast('Score copied! Paste anywhere to share 📋', 'success', 4000); });
            });
    } else {
        navigator.clipboard.writeText(text)
            .then(function() { showToast('Score copied! Paste anywhere to share 📋', 'success', 4000); })
            .catch(function() { showToast('Could not copy automatically.', 'info'); });
    }
}

function challengeFromResult() { fbShowChallengeModal(); }

/* ================================================================
   LOGOUT
   ================================================================ */
function logout() {
    clearInterval(timer);
    const loader = document.getElementById('logout-loader');
    const textEl = document.getElementById('logout-text');
    const barEl  = document.getElementById('logout-bar');
    const msgs   = ['Signing you out…', 'Clearing session…', 'See you soon! 👋'];
    var idx = 0;
    textEl.innerText = msgs[0];
    loader.classList.add('active');
    setTimeout(function() { barEl.classList.add('draining'); }, 50);
    const iv = setInterval(function() {
        idx = Math.min(idx + 1, msgs.length - 1);
        textEl.innerText = msgs[idx];
    }, 400);
    setTimeout(async function() {
        clearInterval(iv);
        textEl.innerText = 'Logged out ✅';
        // FIX #8: both inner callbacks are now async so signOut can be
        // properly awaited. Previously it was fire-and-forget inside a
        // plain setTimeout, meaning the auth state wasn't cleared before
        // the login screen appeared — causing "can't log in after logout".
        setTimeout(async function() {
            window.userDoc = null;
            customImg      = null;
            try { await signOut(fbAuth); } catch(e) { /* ignore */ }
            hideAll();
            document.getElementById('auth-s').classList.remove('hidden');
            setAuthMode('login');
            document.getElementById('u-in').value = '';
            document.getElementById('p-in').value = '';
            loader.classList.remove('active');
            loader.classList.add('fade-out');
            setTimeout(function() {
                loader.classList.remove('fade-out');
                barEl.classList.remove('draining');
            }, 400);
        }, 500);
    }, 1200);
}

/* ================================================================
   FIREBASE HELPERS
   ================================================================ */

/* FIX: Replaced Math.random() invite code (only 9,000 possibilities,
   brute-forceable in minutes) with crypto.randomUUID() which gives
   ~5.3 × 10^36 possibilities — effectively unguessable.            */
function generateInviteCode(username) {
    const safe   = username.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4) || 'USER';
    const random = crypto.randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();
    return safe + '-' + random;   // e.g. JESS-A3F9B2C1
}

async function loadUserDoc(uid) {
    const snap = await getDoc(doc(fbDb, 'users', uid));
    if (snap.exists()) {
        window.userDoc      = snap.data();
        window.userDoc._uid = uid;
        return window.userDoc;
    }
    return null;
}

/* Offline, a Firestore write is queued but its promise stays pending until
   the server answers, so don't hold up the screen for more than 1.5s. */
function settleSoon(write) {
    return Promise.race([write, new Promise(function(done) { setTimeout(done, 1500); })]);
}

async function saveUserDoc() {
    if (!window.userDoc || !window.userDoc._uid) return;
    const uid  = window.userDoc._uid;
    const src  = window.userDoc;

    // FIX #1 & #6: Only write the explicitly allowed fields.
    // Stripping `role` and `disabled` here means a user who does
    //   window.userDoc.role = 'admin'; updateSettings();
    // will NOT be able to persist that change via this path.
    // Firestore security rules are the server-side enforcement;
    // this is an additional client-side defence-in-depth layer.
    const ALLOWED_KEYS = [
        'username', 'hint', 'avatar', 'high', 'totalScore', 'streak', 'lastLogin',
        'mastery', 'badges', 'inviteCode', 'invitedBy', 'inviteCount',
        'notifications'
        // 'role' and 'disabled' are intentionally omitted — admin-only writes
    ];
    const data = {};
    ALLOWED_KEYS.forEach(function(k) {
        if (k in src) data[k] = src[k];
    });
    await settleSoon(setDoc(doc(fbDb, 'users', uid), data, { merge: true }));
}

/* ================================================================
   PUBLIC PROFILE — leaderboard-safe subset of the user document.
   Written to the top-level leaderboard/{uid} collection whenever
   score, streak, badges or avatar change. Any signed-in user can
   read this collection (see Firestore rules), so fbShowLeaderboard
   can query it without touching the private user document.
   ================================================================ */
async function savePublicProfile() {
    if (!window.userDoc || !window.userDoc._uid) return;
    const uid = window.userDoc._uid;
    const d   = window.userDoc;
    try {
        await settleSoon(setDoc(doc(fbDb, 'leaderboard', uid), {
            username:   d.username || '',
            avatar:     d.avatar   || '👤',
            high:       Number(d.high)       || 0,
            totalScore: Number(d.totalScore) || 0,
            streak:     Number(d.streak)     || 0,
            badges:     d.badges             || []
        }));
    } catch (e) { /* silent — leaderboard profile is supplementary */ }
}

/* ================================================================
   FIREBASE AUTH — REGISTER
   FIX 1: Username whitelist check (alphanumeric + underscore).
   FIX 2: hint-in null-check — if element is missing in HTML,
          .value.trim() would throw TypeError, swallowed silently
          as "Registration failed." with no useful feedback.
   FIX 3: avatar-in null-check — same reason.
   FIX 4: navigator.onLine pre-flight check.
   FIX 5: Username key stored as lowercase so "Jesse" and "jesse"
          are treated as the same account in both Auth and Firestore.
   FIX 6: Form fields cleared after successful registration.
   FIX 7: Network / App Check errors surfaced with specific messages.
   ================================================================ */
async function fbRegister() {
    // FIX: the button wasn't disabled and there was no in-flight guard, so
    // an impatient extra click (or two) while the first request was still
    // awaiting createUserWithEmailAndPassword/Firestore fired a *second*
    // concurrent fbRegister() call. Both calls share the same module-level
    // skipAuthObserver flag, so whichever call finished first reset it to
    // false in its `finally` block WHILE THE OTHER CALL WAS STILL MID-WRITE
    // — unblocking the onAuthStateChanged observer too early, which then
    // raced the still-in-flight write, saw an incomplete doc, and signed
    // the new account back out. That's what made it look like it "wasn't
    // registering" until a few retries happened to land without overlap.
    if (registering) {
        showToast('Already creating your account — one moment…', 'info', 2000);
        return;
    }
    registering = true;
    const submitBtn = document.getElementById('auth-main-btn');
    if (submitBtn) submitBtn.disabled = true;

    const username  = document.getElementById('u-in').value.trim();
    const password  = document.getElementById('p-in').value.trim();
    const hintEl    = document.getElementById('hint-in');
    const hint      = hintEl ? hintEl.value.trim() : '';
    const avEl      = document.getElementById('avatar-in');
    const av        = avEl ? avEl.value : '👤';
    const codeEl    = document.getElementById('invite-code-in');
    const invitedBy = codeEl ? codeEl.value.trim().toUpperCase() : null;

    // FIX: every early `return` below used to skip re-enabling the button
    // and clearing the in-flight flag. Route them all through this helper
    // instead so the guard can never get stuck "on".
    function bail(msg) {
        showToast(msg, 'error', msg.length > 60 ? 4000 : 3000);
        registering = false;
        if (submitBtn) submitBtn.disabled = false;
    }

    if (!USERNAME_RE.test(username)) {
        bail('Username must be 3–20 characters: letters, numbers, underscore only.');
        return;
    }
    if (!password) { bail('Please enter a password.'); return; }
    if (password.length < LIMITS.PASSWORD_MIN) {
        bail('Password must be at least ' + LIMITS.PASSWORD_MIN + ' characters.');
        return;
    }
    if (hint.length > LIMITS.HINT_MAX) {
        bail('Security hint must be under ' + LIMITS.HINT_MAX + ' characters.');
        return;
    }

    const finalAvatar = (av === 'custom' && customImg) ? customImg : av;
    if (finalAvatar && finalAvatar.length > LIMITS.AVATAR_MAX) {
        bail('Avatar image is too large. Please use a smaller photo.');
        return;
    }

    const usernameLower = username.toLowerCase();
    const fakeEmail     = usernameLower + '@medlabquiz.local';

    // FIX: createUserWithEmailAndPassword signs the new user in immediately,
    // which fires the onAuthStateChanged observer further down this file.
    // That observer expects a fully-written users/{uid} Firestore doc, but
    // at this point we haven't written it yet — it's written a few lines
    // below, after a transaction + batch commit. Depending on network
    // timing, the observer could see "no doc yet" first, sign the account
    // back out, and show "Account data not found" *while this function was
    // still mid-write* — a race that made registration succeed or fail
    // unpredictably (this is why it sometimes took a few tries). Setting
    // this flag tells the observer to stand down until we're fully done.
    skipAuthObserver = true;

    try {
        showToast('Creating account…', 'info', 5000);

        let cred;
        try {
            cred = await createUserWithEmailAndPassword(fbAuth, fakeEmail, password);
        } catch (authErr) {
            const code = authErr.code || '';
            if (code === 'auth/email-already-in-use') {
                showToast('Username already taken. Please choose another.', 'error');
            } else if (code === 'auth/weak-password') {
                showToast('Password must be at least ' + LIMITS.PASSWORD_MIN + ' characters.', 'error');
            } else if (code === 'auth/network-request-failed') {
                showToast('No internet connection. Please check your network and try again.', 'error', 4000);
            } else if (code === 'auth/app-check-token-expired' || code === 'auth/requests-from-referer-blocked') {
                showToast('Registration blocked by security policy. Contact the admin.', 'error', 5000);
            } else {
                showToast('Registration failed. Please try again.', 'error');
            }
            return;
        }

        const uid        = cred.user.uid;
        const inviteCode = generateInviteCode(username);

        try {
            await runTransaction(fbDb, async function(tx) {
                const usernameRef  = doc(fbDb, 'usernames', usernameLower);
                const usernameSnap = await tx.get(usernameRef);
                if (usernameSnap.exists()) throw new Error('USERNAME_TAKEN');
                tx.set(usernameRef, { uid, hint, displayUsername: username });
            });

            const batch = writeBatch(fbDb);
            batch.set(doc(fbDb, 'users', uid), {
                username,
                hint,
                avatar:        finalAvatar || '👤',
                high:          0,
                totalScore:    0,
                streak:        0,
                lastLogin:     null,
                mastery:       {},
                badges:        [],
                inviteCode,
                invitedBy:     invitedBy || null,
                inviteCount:   0,
                notifications: [],
                role:          'user',
                disabled:      false
            });
            batch.set(doc(fbDb, 'leaderboard', uid), {
                username,
                avatar:     finalAvatar || '👤',
                high:       0,
                totalScore: 0,
                streak:     0,
                badges:     []
            });
            await batch.commit();

        } catch (fsErr) {
            try { await cred.user.delete(); } catch(e) { /* ignore */ }
            if (fsErr.message === 'USERNAME_TAKEN') {
                showToast('Username already taken. Please choose another.', 'error', 4000);
            } else {
                showToast('Registration failed. Please try again.', 'error');
            }
            return;
        }

        // FIX: explicitly sign the brand-new account back out. Previously
        // it stayed signed in (createUserWithEmailAndPassword's default
        // behavior) even though the toast below tells the user to log in
        // manually — now that's actually true, and it removes any chance
        // of the auth observer acting on this session at all.
        try { await signOut(fbAuth); } catch (e) { /* ignore */ }

        // FIX: clear all registration form fields after success
        document.getElementById('u-in').value = '';
        document.getElementById('p-in').value = '';
        if (hintEl) hintEl.value = '';
        if (codeEl) codeEl.value = '';
        customImg = null;
        showToast('Account created! Please log in. ✅', 'success', 3500);
        setTimeout(function() { setAuthMode('login'); }, 400);

    } catch (err) {
        showToast('Registration failed. Please check your connection and try again.', 'error', 4000);
    } finally {
        skipAuthObserver = false;   // FIX: always release the guard, success or failure
        registering       = false;   // FIX: always release the double-submit guard too
        if (submitBtn) submitBtn.disabled = false;
    }
}

/* ================================================================
   FIREBASE AUTH — LOGIN
   FIX: Removed navigator.onLine pre-flight check. navigator.onLine
   is unreliable on Android — it returns false during WiFi→4G
   handoffs and on some mobile networks even with full signal,
   blocking the login before Firebase even tries. Firebase's own
   auth/network-request-failed error code is the reliable signal.
   ================================================================ */
async function fbLogin() {
    if (!loginAllowed()) return;

    const username   = document.getElementById('u-in').value.trim();
    const password   = document.getElementById('p-in').value.trim();
    const rememberMe = document.getElementById('remember-me')?.checked ?? false;

    if (!username) { showToast('Please enter a username.', 'error'); return; }
    if (!password) { showToast('Please enter a password.', 'error'); return; }

    if (!USERNAME_RE.test(username)) {
        showToast('Username must be 3–20 characters: letters, numbers, underscore only.', 'error', 4000);
        return;
    }

    try {
        await setPersistence(fbAuth, rememberMe ? browserLocalPersistence : browserSessionPersistence);
    } catch (e) { /* persistence failure is non-fatal */ }

    const fakeEmail = username.toLowerCase() + '@medlabquiz.local';
    try {
        showToast('Signing in…', 'info', 5000);
        await signInWithEmailAndPassword(fbAuth, fakeEmail, password);
        loginSucceeded();
        // onAuthStateChanged takes it from here
    } catch (err) {
        loginFailed();
        const code = err.code || '';
        if (code === 'auth/network-request-failed') {
            showToast('No internet connection. Please check your network and try again.', 'error', 4000);
        } else if (code === 'auth/too-many-requests') {
            showToast('Too many attempts. Please wait a few minutes and try again.', 'error', 4000);
        } else if (code === 'auth/user-disabled') {
            showToast('This account has been disabled. Contact support.', 'error', 4000);
        } else if (code === 'auth/user-not-found' || code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
            showToast('Invalid username or password. Use "Forgot Password?" if needed.', 'error', 4000);
        } else if (code === 'auth/app-check-token-expired' || code === 'auth/requests-from-referer-blocked') {
            showToast('Sign-in blocked by security policy. Contact the admin.', 'error', 5000);
        } else {
            showToast('Login failed. Check your connection and try again.', 'error', 4000);
        }
    }
}

/* ================================================================
   FIREBASE AUTH — FORGOT PASSWORD
   FIX: Previously scanned ALL user documents to find one username,
   exposing every user's data to the browser and performing an
   O(n) read on every recovery attempt.
   Now does a single O(1) direct lookup on the usernames/{username}
   collection, which stores the hint and is publicly readable.
   The hint is user-chosen (like "my dog's name") and does NOT
   grant access by itself — the admin must still manually reset the
   Firebase Auth password.
   ================================================================ */
async function fbForgot() {
    if (!loginAllowed()) return;

    const username = document.getElementById('u-in').value.trim();
    const hint     = document.getElementById('hint-recover').value.trim();

    if (!username) { showToast('Please enter your username.', 'error'); return; }

    try {
        showToast('Checking…', 'info', 5000);

        // FIX: use lowercase key to match how usernames are stored during registration
        const snap = await getDoc(doc(fbDb, 'usernames', username.toLowerCase()));

        if (snap.exists() && snap.data().hint === hint) {
            loginSucceeded();
            showToast('Hint matched! ✅ Contact your admin to reset your password.', 'success', 5000);
        } else {
            loginFailed();
            // Same message whether username or hint was wrong — prevents user enumeration
            showToast('Username or hint is incorrect.', 'error');
        }
    } catch (err) {
        showToast('Could not check. Please try again.', 'error');
    }
}

/* ================================================================
   DASHBOARD
   FIX: Avatar rendered with makeAvatarEl (createElement +
   setAttribute) instead of innerHTML — prevents XSS if a
   malicious avatar value is stored in Firestore.
   FIX: highEl uses esc() and only numeric d.high is interpolated.
   ================================================================ */
/* ================================================================
   QUESTION COVERAGE PROGRESS
   Shows what % of the entire question bank the player has gotten
   correct at least once (reusing the same d.mastery data already
   tracked for badges), plus how many questions are left. Uses the
   native #coverage-progress / #coverage-label markup in index.html,
   which mirrors the existing rank-progress bar's progress-container
   / progress-fill pattern.
   ================================================================ */
function renderCoverageProgress() {
    const d     = window.userDoc;
    const fill  = document.getElementById('coverage-progress');
    const label = document.getElementById('coverage-label');
    if (!d || !fill || !label || !Array.isArray(quizData) || quizData.length === 0) return;

    let masteredCount = 0;
    if (d.mastery) {
        Object.keys(d.mastery).forEach(function(k) {
            masteredCount += (Array.isArray(d.mastery[k]) ? d.mastery[k].length : 0);
        });
    }
    const total = quizData.length;
    const pct   = Math.min(100, Math.round((masteredCount / total) * 100));

    fill.style.width  = pct + '%';
    label.textContent = pct + '%';
}

async function fbShowMain() {
    hideAll();
    document.getElementById('main-s').classList.remove('hidden');

    const d = window.userDoc;
    if (!d) { logout(); return; }

    const today = new Date().setHours(0, 0, 0, 0);
    var streakIncreased = false;
    var lastLogin = d.lastLogin ? new Date(d.lastLogin).setHours(0, 0, 0, 0) : null;
    if (!lastLogin) {
        d.streak = 1; streakIncreased = true;
    } else if (today === lastLogin + 86400000) {
        d.streak = (d.streak || 0) + 1; streakIncreased = true;
    } else if (today === lastLogin) {
        streakIncreased = false;
    } else if (today > lastLogin + 86400000) {
        d.streak = 1;
    }
    d.lastLogin = today;
    await saveUserDoc();
    await savePublicProfile();   // FIX: keep leaderboard streak in sync

    // FIX: use makeAvatarEl instead of innerHTML string concat
    const avatarSlot = document.getElementById('display-avatar');
    avatarSlot.innerHTML = '';
    avatarSlot.appendChild(makeAvatarEl(d.avatar));

    document.getElementById('display-user').innerText = d.username || '';   // safe

    // FIX: d.high is cast to Number so even if a string was stored it stays numeric
    const high    = Number(d.high) || 0;
    const highEl  = document.getElementById('display-high');
    if (high === 0) {
        highEl.innerHTML = '<span style="color:var(--muted);">No quiz completed yet</span>';
    } else {
        // d.high is a validated integer — safe to interpolate directly
        highEl.innerHTML = 'Best Score: <b>' + high + '</b> pts';
    }

    var rank, rp;
    if (high === 0)       { rank = '🎯 Unranked'; rp = 0; }
    else if (high >= 20)  { rank = '💎 Diamond';  rp = 100; }
    else if (high >= 10)  { rank = '🥇 Gold';     rp = Math.round((high / 20) * 100); }
    else if (high >= 5)   { rank = '🥈 Silver';   rp = Math.round((high / 20) * 100); }
    else                  { rank = '🥉 Bronze';   rp = Math.round((high / 20) * 100); }

    document.getElementById('display-rank').innerText    = rank;   // safe
    document.getElementById('rank-progress').style.width = rp + '%';
    document.getElementById('display-streak').innerText  = d.streak || 0;
    document.getElementById('display-streak').classList.toggle('streak-flame', streakIncreased);

    renderCoverageProgress();   // FIX: new — % of the total question bank covered so far

    fbLoadChallengeBanner();

    const adminBtn = document.getElementById('admin-btn');
    if (adminBtn) {
        adminBtn.classList.toggle('hidden', !isAdmin());
    }
}

/* ================================================================
   MASTERY & BADGES
   ================================================================ */
async function fbUpdateMastery(q) {
    const d = window.userDoc;
    if (!d.mastery)        d.mastery = {};
    if (!d.mastery[q.ssc]) d.mastery[q.ssc] = [];
    if (!d.mastery[q.ssc].includes(q.q)) d.mastery[q.ssc].push(q.q);

    const sscsInSub   = Array.from(new Set(quizData.filter(function(i) { return i.sc === q.sc; }).map(function(i) { return i.ssc; })));
    const totalInSub  = quizData.filter(function(i) { return i.sc === q.sc; }).length;
    var masteredCount = 0;
    sscsInSub.forEach(function(s) { masteredCount += (d.mastery[s] ? d.mastery[s].length : 0); });

    if (masteredCount >= totalInSub && !d.badges.includes(q.sc)) {
        d.badges.push(q.sc);
        setTimeout(function() { alert('🏅 Badge unlocked: ' + q.sc + '!'); }, 400);
    }
    await saveUserDoc();
    await savePublicProfile();   // FIX: push badge updates to leaderboard profile
}

/* ================================================================
   SAVE HIGH SCORE
   FIX: Added totalQuestions parameter. Score is validated against
   the actual number of questions played — a hacker calling
   fbSaveHighScore(9999) directly from the console would be
   blocked by both this check and the Firestore rule (high <= 500).
   ================================================================ */
async function fbSaveHighScore(s, totalQuestions) {
    const d = window.userDoc;
    if (!d) return;
    // FIX: score must be a non-negative integer, cannot exceed questions played
    // or the global cap — whichever is smaller.
    const cap = Math.min(totalQuestions || currentQ.length, LIMITS.SCORE_MAX);
    if (typeof s !== 'number' || !Number.isInteger(s) || s < 0 || s > cap) return;

    // FIX: accumulate the lifetime total across every completed (non-Zen)
    // quiz — this is what the leaderboard now ranks and displays, as
    // opposed to `high` which stays a single best-quiz record.
    d.totalScore = (Number(d.totalScore) || 0) + s;

    if (s > (d.high || 0)) d.high = s;

    await saveUserDoc();
    await savePublicProfile();   // FIX: push updated totals to leaderboard profile
}

/* ================================================================
   LEADERBOARD
   Reads from the top-level leaderboard/{uid} collection which
   contains only public fields: username, avatar, high, streak,
   badges. Any signed-in user can read this collection per the
   Firestore rule:  match /leaderboard/{uid} { allow read: if isSignedIn(); }
   Private user data (hint, inviteCode, notifications) is never
   touched by this function.
   ================================================================ */
async function fbShowLeaderboard() {
    hideAll();
    document.getElementById('lead-s').classList.remove('hidden');
    const list = document.getElementById('lead-list');
    list.innerHTML = '<p style="text-align:center;color:var(--muted);">Loading…</p>';

    try {
        const snap   = await getDocs(collection(fbDb, 'leaderboard'));
        const ranked = [];
        snap.forEach(function(d) {
            const data = d.data();
            if (typeof data.username !== 'string' || !data.username) return;
            ranked.push({
                name:   data.username,
                // FIX: leaderboard now ranks/displays the lifetime totalScore
                // (sum of every completed quiz) rather than a single best
                // quiz's `high` score.
                score:  data.totalScore || 0,
                avatar: data.avatar || '👤'
            });
        });
        ranked.sort(function(a, b) { return b.score - a.score; });
        list.innerHTML = '';

        if (ranked.length === 0) {
            list.innerHTML = '<p style="text-align:center;">No players yet!</p>';
            return;
        }

        const myName   = window.userDoc ? window.userDoc.username : '';
        const played   = ranked.filter(function(p) { return p.score > 0; });
        const unranked = ranked.filter(function(p) { return p.score === 0; });

        played.forEach(function(p, i) {
            const row    = document.createElement('div');
            const isMe   = p.name === myName;
            const isTop3 = i < 3;
            row.className = 'lead-row' + (isMe ? ' me' : '') + (isTop3 ? ' top3' : '');

            // FIX: build row with DOM — no innerHTML with Firestore data
            const left = document.createElement('span');
            left.className = 'lead-left';

            // Medal
            if (i < 3) {
                const medal = document.createElement('span');
                medal.textContent = i === 0 ? '🥇' : i === 1 ? '🥈' : '🥉';
                left.appendChild(medal);
            } else {
                const pos = document.createElement('span');
                pos.style.cssText = 'color:var(--muted);font-size:0.85rem;';
                pos.textContent = '#' + (i + 1);
                left.appendChild(pos);
            }

            // Avatar
            left.appendChild(makeAvatarEl(p.avatar, 28));

            // Name
            const nameSpan = document.createElement('span');
            nameSpan.className = 'lead-name';
            nameSpan.textContent = p.name;    // textContent — XSS-safe
            if (isMe) {
                const youTag = document.createElement('span');
                youTag.className = 'you-tag';
                youTag.textContent = ' (You)';
                nameSpan.appendChild(youTag);
            }
            left.appendChild(nameSpan);

            // Tier badge
            // FIX: thresholds raised — p.score is now a lifetime cumulative
            // total rather than one quiz's score, so the old 5/10/20 cutoffs
            // would put almost everyone in Diamond after a couple of quizzes.
            // Adjust these numbers to whatever pacing feels right.
            const tier = document.createElement('span');
            if      (p.score >= 200) { tier.className = 'tier-badge diamond'; tier.textContent = '💎 Diamond'; }
            else if (p.score >= 100) { tier.className = 'tier-badge gold';    tier.textContent = '🏅 Gold'; }
            else if (p.score >= 30)  { tier.className = 'tier-badge silver';  tier.textContent = '🔘 Silver'; }
            else                     { tier.className = 'tier-badge bronze';  tier.textContent = '🎖 Bronze'; }
            left.appendChild(tier);

            // Score
            const scoreEl = document.createElement('b');
            scoreEl.className = 'lead-score';
            scoreEl.textContent = p.score + ' pts';

            row.appendChild(left);
            row.appendChild(scoreEl);
            list.appendChild(row);
        });

        if (unranked.length > 0) {
            const div = document.createElement('div');
            div.style.cssText = 'text-align:center;font-size:0.75rem;font-weight:800;text-transform:uppercase;letter-spacing:1px;color:var(--muted);padding:12px 0 6px;border-top:1px dashed var(--border);margin-top:8px;';
            div.textContent = '— Not Yet Ranked —';   // textContent — safe
            list.appendChild(div);

            unranked.forEach(function(p) {
                const row = document.createElement('div');
                row.className = 'lead-row' + (p.name === myName ? ' me' : '');
                row.style.opacity = '0.6';
                const left = document.createElement('span');
                left.textContent = '🎯 ';
                left.appendChild(makeAvatarEl(p.avatar, 28));
                const nameNode = document.createTextNode(' ' + p.name + (p.name === myName ? ' (You)' : ''));
                left.appendChild(nameNode);
                const right = document.createElement('b');
                right.style.cssText = 'color:var(--muted);font-size:0.8rem;';
                right.textContent = 'No quiz completed';
                row.appendChild(left);
                row.appendChild(right);
                list.appendChild(row);
            });
        }
    } catch (err) {
        list.innerHTML = '<p style="text-align:center;color:var(--danger);">Could not load leaderboard.</p>';
    }
}

/* ================================================================
   TROPHIES
   FIX: BADGE_DATA values are app-defined emoji strings (safe),
   badge names (keys) are also app-defined — still esc() for
   defence-in-depth.
   ================================================================ */
function fbShowTrophies() {
    hideAll();
    document.getElementById('trophy-s').classList.remove('hidden');
    const grid = document.getElementById('badge-grid');
    const d    = window.userDoc || {};
    grid.innerHTML = '';
    Object.keys(BADGE_DATA).forEach(function(name) {
        const owned = d.badges && d.badges.includes(name);
        const card  = document.createElement('div');
        card.className = 'badge-card' + (owned ? ' owned' : '');
        card.innerHTML =
            '<div style="font-size:2.5rem;filter:' + (owned ? 'none' : 'grayscale(1) opacity(0.25)') + ';margin-bottom:8px;">' + esc(BADGE_DATA[name]) + '</div>' +
            '<b>' + esc(name) + '</b>' +
            '<div style="font-size:0.72rem;color:var(--muted);margin-top:4px;">' + (owned ? '✅ Unlocked' : 'Locked') + '</div>';
        grid.appendChild(card);
    });
}

/* ================================================================
   SETTINGS
   FIX #7:  Avatar format validated — only data:image/* accepted.
   FIX #11: Password change now prompts for current password and
            calls reauthenticateWithCredential first. Firebase
            requires re-auth for sensitive operations when the
            session is older than a few minutes; without it the
            update throws auth/requires-recent-login silently.
   ================================================================ */
async function fbUpdateSettings() {
    const d  = window.userDoc;
    const np = document.getElementById('set-pass').value.trim();
    const av = document.getElementById('set-avatar').value;

    const newAvatar = customImg ? customImg : av;

    // FIX #7: reject non-image data URIs and remote URLs
    if (newAvatar && newAvatar.length > 10) {
        if (!newAvatar.startsWith('data:image/') && newAvatar.length > 10) {
            // Allow short emoji values (length ≤ 10) but reject everything else
            // that isn't a proper image data URI
            showToast('Invalid avatar format. Please re-upload your photo.', 'error');
            return;
        }
    }

    // FIX: size guard before writing
    if (newAvatar && newAvatar.length > LIMITS.AVATAR_MAX) {
        showToast('Avatar image is too large. Please use a smaller photo.', 'error');
        return;
    }

    d.avatar = newAvatar;
    await saveUserDoc();
    await savePublicProfile();   // push avatar change to leaderboard profile

    if (np) {
        if (np.length < LIMITS.PASSWORD_MIN) {
            showToast('Password must be at least ' + LIMITS.PASSWORD_MIN + ' characters.', 'error');
            return;
        }
        if (fbAuth.currentUser) {
            // FIX #11: re-authenticate before the sensitive password update
            const currentPw = window.prompt('Enter your CURRENT password to confirm the change:');
            if (!currentPw) {
                showToast('Password change cancelled.', 'info');
                return;
            }
            try {
                const credential = EmailAuthProvider.credential(
                    fbAuth.currentUser.email, currentPw
                );
                await reauthenticateWithCredential(fbAuth.currentUser, credential);
                await fbAuth.currentUser.updatePassword(np);
            } catch (e) {
                if (e.code === 'auth/wrong-password' || e.code === 'auth/invalid-credential') {
                    showToast('Current password is incorrect. Password not changed.', 'error', 4000);
                } else {
                    showToast('Password update failed. Please log out and back in, then try again.', 'error', 4000);
                }
                return;
            }
        }
    }
    customImg = null;
    showToast('Settings saved! ✅', 'success');
    fbShowMain();
}

async function fbResetData() {
    if (!confirm('This will wipe your progress and badges. Continue?')) return;
    const d      = window.userDoc;
    // FIX: streak was never reset here even though it's part of visible
    // "progress" (shown right on the main screen, and reset by the admin's
    // equivalent adminResetProgress action) — leaving it made the reset
    // look partial/incomplete.
    const prevHigh = d.high; const prevTotal = d.totalScore; const prevStreak = d.streak;
    const prevMastery = d.mastery; const prevBadges = d.badges;
    d.mastery    = {}; d.badges = []; d.high = 0; d.totalScore = 0; d.streak = 0;
    try {
        // FIX: previously any failure here (e.g. rejected by Firestore
        // security rules) was never caught — saveUserDoc()'s promise
        // rejected silently, window.userDoc had already been mutated
        // locally, and the UI showed "Progress reset." even though
        // nothing was actually written. Wrap in try/catch, and roll the
        // local copy back if the server write didn't go through — the
        // write is a single atomic setDoc, so either everything applied
        // or nothing did — so the UI never lies about what's saved.
        await saveUserDoc();
        await savePublicProfile();   // FIX: keep leaderboard total in sync with the reset
        showToast('Progress reset.', 'info');
    } catch (e) {
        d.high = prevHigh; d.totalScore = prevTotal; d.streak = prevStreak;
        d.mastery = prevMastery; d.badges = prevBadges;
        showToast('Could not reset progress — please try again.', 'error', 4000);
        return;
    }
    fbShowMain();
}

/* ================================================================
   CHALLENGES
   FIX 1: ch.from, ch.to, ch.topic all went into innerHTML raw.
          A malicious username like '</b><script>…</script>' would
          execute. Now all Firestore strings go through esc().
   FIX 2: The Accept button previously built an onclick="…" string
          with ch._id, ch.from etc. interpolated — a value
          containing ' would break out of the string. Now the
          button is built with createElement and stores values
          in dataset attributes, with a proper event listener.
   ================================================================ */
async function fbLoadChallenges() {
    const list   = document.getElementById('challenges-list');
    const myName = window.userDoc ? window.userDoc.username : '';
    if (!list || !myName) return;

    try {
        const snap = await getDocs(collection(fbDb, 'challenges'));
        const all  = [];
        snap.forEach(function(d) {
            const ch = d.data(); ch._id = d.id;
            if (ch.from === myName || ch.to === myName) all.push(ch);
        });
        all.sort(function(a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
        list.innerHTML = '';

        if (all.length === 0) {
            list.innerHTML = '<p style="color:var(--muted);font-size:0.9rem;text-align:center;padding:10px;">No active challenges yet.<br>Finish a quiz and challenge a friend! ⚔️</p>';
            return;
        }

        all.forEach(function(ch) {
            const isIncoming = ch.to === myName;
            const card       = document.createElement('div');
            card.className   = 'challenge-card' + (isIncoming ? ' incoming' : '');

            var badge = '';
            if      (ch.status === 'pending') badge = '<span class="ch-badge pending">⏳ Pending</span>';
            else if (ch.status === 'beaten')  badge = '<span class="ch-badge beaten">🏆 Beaten!</span>';

            if (isIncoming) {
                // FIX: esc() on all Firestore strings
                card.innerHTML =
                    '<div class="ch-header">' + badge + '<span class="ch-tag incoming-tag">INCOMING</span></div>' +
                    '<b>' + esc(ch.from) + '</b> challenges you on <b>' + esc(ch.topic) + '</b><br>' +
                    '<span style="color:var(--danger);font-weight:800;">Beat their score: ' + Number(ch.score) + '</span>';

                if (ch.status === 'pending') {
                    // FIX: createElement + dataset instead of onclick string
                    const btn = document.createElement('button');
                    btn.className = 'btn primary sm';
                    btn.style.cssText = 'margin-top:10px;width:100%;';
                    btn.textContent = '⚔️ Accept & Play';
                    btn.dataset.chalId = ch._id;
                    btn.dataset.from   = ch.from;
                    btn.dataset.topic  = ch.topic;
                    btn.dataset.cat    = ch.cat  || '';
                    btn.dataset.sub    = ch.sub  || '';
                    btn.dataset.ssc    = ch.ssc  || '';
                    btn.addEventListener('click', function() {
                        acceptChallenge(
                            this.dataset.chalId,
                            this.dataset.from,
                            this.dataset.topic,
                            this.dataset.cat,
                            this.dataset.sub,
                            this.dataset.ssc
                        );
                    });
                    card.appendChild(btn);
                }
            } else {
                // FIX: esc() on all Firestore strings
                card.innerHTML =
                    '<div class="ch-header">' + badge + '<span class="ch-tag outgoing-tag">OUTGOING</span></div>' +
                    'You challenged <b>' + esc(ch.to) + '</b> on <b>' + esc(ch.topic) + '</b><br>' +
                    '<span style="color:var(--muted);font-size:0.85rem;">Your score: ' + Number(ch.score) + '</span>';
            }
            list.appendChild(card);
        });
    } catch (err) {
        list.innerHTML = '<p style="color:var(--danger);font-size:0.85rem;text-align:center;">Could not load challenges.</p>';
    }
}

async function fbShowChallengeModal() {
    const myName = window.userDoc ? window.userDoc.username : '';
    const topic  = currentSsc || currentSub || '';
    if (!topic) { showToast('Finish a quiz first to challenge someone!', 'error'); return; }

    try {
        // FIX: read from leaderboard collection (public) instead of private user docs
        const snap    = await getDocs(collection(fbDb, 'leaderboard'));
        const players = [];
        snap.forEach(function(d) {
            const data = d.data();
            if (typeof data.username !== 'string') return;
            if (data.username && data.username !== myName) {
                players.push(data.username);
            }
        });

        if (players.length === 0) { showToast('No other players registered yet.', 'info'); return; }

        var existing = document.getElementById('challenge-modal');
        if (existing) existing.remove();

        const modal     = document.createElement('div');
        modal.id        = 'challenge-modal';
        modal.className = 'challenge-modal-overlay';

        // FIX: Build modal with DOM methods — topic comes from local quizData
        // but still esc() for defence-in-depth. Options use textContent.
        const box = document.createElement('div');
        box.className = 'challenge-modal-box';
        box.innerHTML =
            '<h3>⚔️ Challenge a Friend</h3>' +
            '<p style="color:var(--muted);font-size:0.85rem;margin-bottom:14px;">Topic: <b>' + esc(topic) + '</b> · Your score: <b>' + score + '</b></p>' +
            '<label class="field-label">Choose a player</label>';

        const sel = document.createElement('select');
        sel.id = 'challenge-target';
        sel.style.marginBottom = '14px';
        players.forEach(function(p) {
            const opt = document.createElement('option');
            opt.value = p;               // value set via property — XSS-safe
            opt.textContent = p;         // textContent — XSS-safe
            sel.appendChild(opt);
        });
        box.appendChild(sel);

        const sendBtn = document.createElement('button');
        sendBtn.className = 'btn primary';
        sendBtn.textContent = 'Send Challenge ⚔️';
        sendBtn.addEventListener('click', fbSendChallenge);
        box.appendChild(sendBtn);

        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'btn secondary';
        cancelBtn.style.marginTop = '8px';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', function() { modal.remove(); });
        box.appendChild(cancelBtn);

        modal.appendChild(box);
        document.body.appendChild(modal);
    } catch (err) {
        showToast('Could not load players.', 'error');
    }
}

async function fbSendChallenge() {
    const myName = window.userDoc ? window.userDoc.username : '';
    const selEl  = document.getElementById('challenge-target');
    const target = selEl ? selEl.value : null;
    if (!target) return;

    // FIX: validate that score is a sensible integer before writing
    const safeScore = (typeof score === 'number' && Number.isInteger(score) && score >= 0)
        ? Math.min(score, LIMITS.SCORE_MAX) : 0;

    const topic = currentSsc || currentSub || currentCat;
    try {
        // FIX #12: use a random UUID instead of the predictable
        // myName_target_timestamp pattern which was guessable/enumerable.
        await setDoc(doc(fbDb, 'challenges', crypto.randomUUID()), {
            from:      myName,
            fromUid:   fbAuth.currentUser ? fbAuth.currentUser.uid : '',  // FIX: store UID for direct notification writes
            to:        target,
            topic:     topic,
            cat:       currentCat,
            sub:       currentSub,
            ssc:       currentSsc,
            score:     safeScore,
            status:    'pending',
            createdAt: Date.now()
        });
        const modal = document.getElementById('challenge-modal');
        if (modal) modal.remove();
        showToast('Challenge sent to ' + target + '! ⚔️', 'success', 3500);
    } catch (err) {
        showToast('Could not send challenge.', 'error');
    }
}

function acceptChallenge(chalId, from, topic, cat, sub, ssc) {
    window._activeChallengeId   = chalId;
    window._activeChallengeFrom = from;
    showToast('Starting challenge vs ' + esc(from) + '! Good luck! ⚔️', 'info', 2500);
    setTimeout(function() { startQuiz(cat, sub, ssc); }, 600);
}

async function fbCheckChallengeResult(finalScore) {
    const chalId = window._activeChallengeId;
    if (!chalId) return;
    const myName = window.userDoc ? window.userDoc.username : '';
    try {
        const snap = await getDoc(doc(fbDb, 'challenges', chalId));
        if (!snap.exists()) return;
        const ch = snap.data();

        // FIX #5: Verify the current user is actually the challenge recipient.
        // Without this check, someone who sets window._activeChallengeId from
        // the console could write their score onto a challenge meant for someone else.
        // Firestore rules are the server-side enforcement, but this adds an
        // early client-side gate with a clear error.
        if (ch.to !== myName) {
            window._activeChallengeId = null;
            return; // silently ignore — this challenge isn't addressed to us
        }

        // FIX: validate finalScore before writing it anywhere
        const safeScore = (typeof finalScore === 'number' && Number.isInteger(finalScore) && finalScore >= 0)
            ? Math.min(finalScore, LIMITS.SCORE_MAX) : 0;

        if (safeScore > ch.score) {
            await setDoc(doc(fbDb, 'challenges', chalId), Object.assign({}, ch, {
                status: 'beaten', beatenBy: myName, beatenScore: safeScore
            }));
            showToast('You beat the challenge! 🏆 ' + esc(ch.from) + ' will be notified.', 'success', 4000);

            // FIX: Use ch.fromUid (stored at challenge creation) for a direct
            // O(1) doc lookup instead of scanning all users. This works even
            // with restricted Firestore read rules because we're writing to
            // the challenger's own doc (allowed by isCrossUserNotifUpdate rule).
            if (ch.fromUid) {
                try {
                    const challengerSnap = await getDoc(doc(fbDb, 'users', ch.fromUid));
                    if (challengerSnap.exists()) {
                        const cData  = challengerSnap.data();
                        const notifs = (cData.notifications || []);
                        notifs.unshift({
                            msg:  myName + ' beat your challenge on ' + ch.topic +
                                  '! (' + safeScore + ' vs ' + ch.score + ')',
                            seen: false,
                            ts:   Date.now()
                        });
                        await setDoc(doc(fbDb, 'users', ch.fromUid), Object.assign({}, cData, {
                            notifications: notifs.slice(0, 10)
                        }));
                    }
                } catch (notifErr) { /* silent — notification is best-effort */ }
            }
        } else {
            showToast("Good try! You didn't beat " + esc(ch.from) + "'s score of " + ch.score + " this time.", 'info', 4000);
        }
    } catch (err) { /* silent */ }
    window._activeChallengeId = null;
}

/* ================================================================
   CHALLENGE BANNER
   FIX: n.msg previously went into innerHTML directly —
   a stored notification message containing HTML would execute.
   Now rendered with textContent, which never parses markup.
   ================================================================ */
async function fbLoadChallengeBanner() {
    const myName = window.userDoc ? window.userDoc.username : '';
    const banner = document.getElementById('challenge-banner');
    if (!banner || !myName) return;
    try {
        const snap    = await getDocs(collection(fbDb, 'challenges'));
        const pending = [];
        snap.forEach(function(d) {
            const ch = d.data();
            if (ch.to === myName && ch.status === 'pending') pending.push(ch);
        });
        const notifs = (window.userDoc.notifications || []).filter(function(n) { return !n.seen; });
        if (pending.length === 0 && notifs.length === 0) { banner.classList.add('hidden'); return; }

        banner.classList.remove('hidden');
        banner.innerHTML = '';

        notifs.forEach(function(n) {
            const el = document.createElement('div');
            el.className = 'challenge-notif';
            // FIX: textContent — never innerHTML for stored notification messages
            el.textContent = '🏆 ' + n.msg;
            banner.appendChild(el);
        });

        if (pending.length > 0) {
            const el = document.createElement('div');
            el.className = 'challenge-notif incoming-notif';
            // This string has no Firestore data in it — just a count (integer) — safe
            el.innerHTML = '⚔️ You have <b>' + pending.length + '</b> pending challenge' +
                           (pending.length > 1 ? 's' : '') +
                           '! <button class="btn primary sm" style="margin-left:8px;" onclick="showShare()">View →</button>';
            banner.appendChild(el);
        }
    } catch (err) { /* silent */ }
}

/* ================================================================
   AUTH STATE OBSERVER
   FIX: Wrapped in try/catch. Without this, any async throw from
   loadUserDoc (network error, Firestore permission-denied, App
   Check rejection) was silently swallowed, leaving the user on a
   blank screen with no feedback or on the loading spinner forever.
   ================================================================ */
onAuthStateChanged(fbAuth, async function(fbUser) {
    if (skipAuthObserver) return;   // FIX: don't race an in-progress registration (see fbRegister)
    if (!fbUser) return;   // Not signed in — auth screen already showing
    try {
        const data = await loadUserDoc(fbUser.uid);
        if (data) {
            if (data.disabled) {
                await signOut(fbAuth);
                hideAll();
                document.getElementById('auth-s').classList.remove('hidden');
                setAuthMode('login');
                showToast('This account has been disabled. Contact support.', 'error', 5000);
                return;
            }
            showLoginLoader(function() { fbShowMain(); });
        } else {
            // Firestore doc missing — registration may have partially failed.
            // The Firebase Auth account exists (we're signed in) but the
            // Firestore user document was never created or was deleted.
            await signOut(fbAuth);
            hideAll();
            document.getElementById('auth-s').classList.remove('hidden');
            showToast('Account data not found. Please contact the admin to restore your account.', 'error', 6000);
        }
    } catch (err) {
        try { await signOut(fbAuth); } catch (e) { /* ignore */ }
        hideAll();
        document.getElementById('auth-s').classList.remove('hidden');
        const code = err.code || '';
        if (code === 'permission-denied') {
            showToast('Access denied. Please check your connection and try again.', 'error', 5000);
        } else if (code === 'unavailable' || code === 'auth/network-request-failed') {
            showToast('No internet connection. Please check your network and try again.', 'error', 5000);
        } else {
            showToast('Could not load your account. Please check your connection and try again.', 'error', 5000);
        }
    }
});

/* ================================================================
   ANTI-CHEAT
   ================================================================ */
document.addEventListener('contextmenu', function(e) {
    if (document.getElementById('game-s') &&
        !document.getElementById('game-s').classList.contains('hidden')) {
        e.preventDefault();
        showToast('Right-click is disabled during the quiz.', 'error', 2000);
    }
});

(function() {
    var devtoolsOpen = false;
    var THRESHOLD    = 160;
    function check() {
        var widthGap  = window.outerWidth  - window.innerWidth;
        var heightGap = window.outerHeight - window.innerHeight;
        var open      = widthGap > THRESHOLD || heightGap > THRESHOLD;
        if (open && !devtoolsOpen) {
            devtoolsOpen = true;
            if (document.getElementById('game-s') &&
                !document.getElementById('game-s').classList.contains('hidden')) {
                showToast('⚠️ Developer tools detected. This will be logged.', 'error', 5000);
            }
        } else if (!open && devtoolsOpen) {
            devtoolsOpen = false;
        }
    }
    setInterval(check, 1000);
})();

/* ================================================================
   ADMIN PANEL
   FIX #13: Removed ADMIN_USERNAMES hardcoded array. Anyone reading
   the source code previously learned the admin's username — an
   unnecessary information disclosure. Admin status is now determined
   solely by the role field in the Firestore user document, which is
   only writable by existing admins (enforced server-side by rules).
   FIX: isAdmin() guard added to every admin function.
   Without this, any logged-in user who found the function name
   could call e.g. adminPromote(someUID, 'victim') from the
   console. Firestore rules are the final enforcement, but this
   adds an earlier gate and a clear error message.
   ================================================================ */
function isAdmin() {
    // FIX #13: role check only — no hardcoded username list
    const d = window.userDoc || {};
    return d.role === 'admin';
}

function showAdmin() {
    if (!isAdmin()) { showToast('Access denied.', 'error'); return; }
    hideAll();
    document.getElementById('admin-s').classList.remove('hidden');
    adminLoadPlayers();
}

async function adminLoadPlayers() {
    if (!isAdmin()) { showToast('Access denied.', 'error'); return; }

    const listEl  = document.getElementById('admin-player-list');
    const statsEl = document.getElementById('admin-stats-bar');
    listEl.innerHTML  = '<p style="text-align:center;color:var(--muted);padding:20px;">Loading players…</p>';
    statsEl.innerHTML = '';

    try {
        const snap = await getDocs(collection(fbDb, 'users'));
        window._adminPlayers = [];
        snap.forEach(function(d) {
            const data = d.data();
            data._uid  = d.id;
            window._adminPlayers.push(data);
        });
        window._adminPlayers.sort(function(a, b) { return (b.high || 0) - (a.high || 0); });

        const total    = window._adminPlayers.length;
        const played   = window._adminPlayers.filter(function(p) { return p.high > 0; }).length;
        const disabled = window._adminPlayers.filter(function(p) { return p.disabled; }).length;
        const admins   = window._adminPlayers.filter(function(p) { return p.role === 'admin'; }).length;

        statsEl.innerHTML =
            '<div class="admin-stat"><b>' + total    + '</b><span>Total</span></div>' +
            '<div class="admin-stat"><b>' + played   + '</b><span>Played</span></div>' +
            '<div class="admin-stat"><b>' + disabled + '</b><span>Disabled</span></div>' +
            '<div class="admin-stat"><b>' + admins   + '</b><span>Admins</span></div>';

        adminRenderPlayers(window._adminPlayers);

    } catch (err) {
        const code = (err.code || '');
        let msg = '';
        if (code === 'permission-denied') {
            msg = '⚠️ Firestore rules are blocking admin reads. Check your Firestore security rules.';
        } else if (code === 'unavailable' || code === 'auth/network-request-failed') {
            msg = '📶 No internet connection. Please check your network.';
        } else {
            msg = 'Could not load players. Please try again.';
        }
        listEl.innerHTML =
            '<div style="text-align:center;padding:20px;">' +
                '<p style="color:var(--danger);margin-bottom:12px;">' + msg + '</p>' +
                '<button class="btn secondary sm" onclick="adminLoadPlayers()">🔄 Retry</button>' +
            '</div>';
    }
}

function adminFilterPlayers() {
    const query   = document.getElementById('admin-search').value.trim().toLowerCase();
    const players = (window._adminPlayers || []).filter(function(p) {
        return !query || (p.username || '').toLowerCase().includes(query);
    });
    adminRenderPlayers(players);
}

/* ================================================================
   adminRenderPlayers
   FIX: Added Auth Email display so admin can look up any user in
        Firebase Console → Authentication to reset their password.
   FIX: Added Last Login display to help diagnose stale accounts.
   FIX: Added "🔧 Repair" button for accounts with missing Firestore
        data (partial registration failure).
   ================================================================ */
function adminRenderPlayers(players) {
    const listEl = document.getElementById('admin-player-list');
    listEl.innerHTML = '';

    if (players.length === 0) {
        listEl.innerHTML = '<p style="text-align:center;color:var(--muted);padding:20px;">No players found.</p>';
        return;
    }

    const myName = (window.userDoc || {}).username;

    players.forEach(function(p) {
        const isDisabled = p.disabled || false;
        const isAdminP   = p.role === 'admin';
        const isSelf     = p.username === myName;

        const card = document.createElement('div');
        card.className = 'admin-player-card' + (isDisabled ? ' disabled-player' : '');

        const avatarEl = makeAvatarEl(p.avatar, 36);

        const roleBadge   = isAdminP   ? '<span class="role-badge admin-role">🛡️ Admin</span>'       : '<span class="role-badge user-role">👤 User</span>';
        const statusBadge = isDisabled ? '<span class="role-badge disabled-role">🚫 Disabled</span>' : '<span class="role-badge active-role">✅ Active</span>';

        // Auth email — this is what to search in Firebase Console → Authentication
        // to manually reset a user's password.
        const authEmail  = (p.username || '').toLowerCase() + '@medlabquiz.local';

        // Last login — shown as a date or "Never" if null
        var lastLoginStr = 'Never';
        if (p.lastLogin) {
            const d = new Date(p.lastLogin);
            lastLoginStr = d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
        }

        const topDiv = document.createElement('div');
        topDiv.className = 'admin-player-top';
        topDiv.innerHTML =
            '<div class="admin-player-info">' +
                '<div>' +
                    '<b>' + esc(p.username || 'Unknown') + '</b>' +
                    '<div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:3px;">' + roleBadge + statusBadge + '</div>' +
                    // Auth email shown in muted style — for Firebase Console lookup
                    '<div style="font-size:0.72rem;color:var(--muted);margin-top:4px;word-break:break-all;">📧 ' + esc(authEmail) + '</div>' +
                    '<div style="font-size:0.72rem;color:var(--muted);">🕐 Last login: ' + lastLoginStr + '</div>' +
                '</div>' +
            '</div>' +
            '<div class="admin-player-stats">' +
                '<span>🏆 ' + Number(p.high   || 0) + ' pts</span>' +
                '<span>🔥 ' + Number(p.streak || 0) + ' streak</span>' +
                '<span>🏅 ' + ((p.badges || []).length) + ' badges</span>' +
            '</div>';

        const infoDiv = topDiv.querySelector('.admin-player-info');
        infoDiv.insertBefore(avatarEl, infoDiv.firstChild);
        card.appendChild(topDiv);

        const actionsDiv = document.createElement('div');
        actionsDiv.className = 'admin-actions';

        // "Copy Auth Email" button — lets admin quickly copy the email to
        // paste into Firebase Console → Authentication search box to
        // manually reset a user's password when they can't log in.
        const copyEmailBtn = document.createElement('button');
        copyEmailBtn.className = 'admin-action-btn';
        copyEmailBtn.style.cssText = 'background:var(--surface);border:1px solid var(--border);color:var(--text);';
        copyEmailBtn.textContent = '📋 Copy Auth Email';
        copyEmailBtn.dataset.email = authEmail;
        copyEmailBtn.addEventListener('click', function() {
            navigator.clipboard.writeText(this.dataset.email)
                .then(function() { showToast('Auth email copied! Paste in Firebase Console → Authentication to reset password.', 'success', 5000); })
                .catch(function() { showToast('Email: ' + authEmail, 'info', 6000); });
        });
        actionsDiv.appendChild(copyEmailBtn);

        if (!isSelf) {
            const uid2  = p._uid;
            const uname = p.username;

            // Toggle disable
            const toggleBtn = document.createElement('button');
            toggleBtn.className = 'admin-action-btn ' + (isDisabled ? 'enable-btn' : 'disable-btn');
            toggleBtn.textContent = isDisabled ? '✅ Enable' : '🚫 Disable';
            toggleBtn.dataset.uid      = uid2;
            toggleBtn.dataset.username = uname;
            toggleBtn.dataset.disabled = String(isDisabled);
            toggleBtn.addEventListener('click', function() {
                adminToggleDisable(this.dataset.uid, this.dataset.username, this.dataset.disabled === 'true');
            });
            actionsDiv.appendChild(toggleBtn);

            // Promote / Demote
            if (!isAdminP) {
                const promoteBtn = document.createElement('button');
                promoteBtn.className = 'admin-action-btn promote-btn';
                promoteBtn.textContent = '🛡️ Make Admin';
                promoteBtn.dataset.uid      = uid2;
                promoteBtn.dataset.username = uname;
                promoteBtn.addEventListener('click', function() { adminPromote(this.dataset.uid, this.dataset.username); });
                actionsDiv.appendChild(promoteBtn);
            } else {
                const demoteBtn = document.createElement('button');
                demoteBtn.className = 'admin-action-btn demote-btn';
                demoteBtn.textContent = '👤 Remove Admin';
                demoteBtn.dataset.uid      = uid2;
                demoteBtn.dataset.username = uname;
                demoteBtn.addEventListener('click', function() { adminDemote(this.dataset.uid, this.dataset.username); });
                actionsDiv.appendChild(demoteBtn);
            }

            // Reset progress
            const resetBtn = document.createElement('button');
            resetBtn.className = 'admin-action-btn reset-btn';
            resetBtn.textContent = '🔄 Reset Progress';
            resetBtn.dataset.uid      = uid2;
            resetBtn.dataset.username = uname;
            resetBtn.addEventListener('click', function() { adminResetProgress(this.dataset.uid, this.dataset.username); });
            actionsDiv.appendChild(resetBtn);

            // Repair account — recreates Firestore doc if missing fields
            const repairBtn = document.createElement('button');
            repairBtn.className = 'admin-action-btn';
            repairBtn.style.cssText = 'background:#7c3aed;color:#fff;';
            repairBtn.textContent = '🔧 Repair Account';
            repairBtn.dataset.uid      = uid2;
            repairBtn.dataset.username = uname;
            repairBtn.addEventListener('click', function() { adminRepairAccount(this.dataset.uid, this.dataset.username); });
            actionsDiv.appendChild(repairBtn);

            // Delete
            const deleteBtn = document.createElement('button');
            deleteBtn.className = 'admin-action-btn delete-btn';
            deleteBtn.textContent = '🗑️ Delete';
            deleteBtn.dataset.uid      = uid2;
            deleteBtn.dataset.username = uname;
            deleteBtn.addEventListener('click', function() { adminDeleteUser(this.dataset.uid, this.dataset.username); });
            actionsDiv.appendChild(deleteBtn);

        } else {
            const selfNote = document.createElement('span');
            selfNote.style.cssText = 'color:var(--muted);font-size:0.8rem;font-style:italic;';
            selfNote.textContent = 'This is you';
            actionsDiv.appendChild(selfNote);
        }

        card.appendChild(actionsDiv);
        listEl.appendChild(card);
    });
}

/* ================================================================
   adminRepairAccount
   Repairs an account where the Firebase Auth record exists (the
   user can be seen in Firebase Console) but their Firestore
   users/{uid} document has missing or corrupted fields — which
   causes loadUserDoc to return null and the "Account data not
   found" error on login.
   This does NOT reset the password — password resets must be done
   manually in Firebase Console → Authentication → find the user
   by their Auth Email → three-dot menu → Change password.
   ================================================================ */
async function adminRepairAccount(uid, username) {
    if (!isAdmin()) { showToast('Access denied.', 'error'); return; }
    if (!confirm('Repair Firestore data for ' + username + '?\n\nThis will fill in any missing fields without touching their score, badges, or password. Use this when a user says "Account data not found" on login.')) return;

    try {
        const snap = await getDoc(doc(fbDb, 'users', uid));
        const existing = snap.exists() ? snap.data() : {};

        // Merge existing data with safe defaults for any missing fields
        const repaired = Object.assign({
            username:      username,
            hint:          '',
            avatar:        '👤',
            high:          0,
            totalScore:    0,
            streak:        0,
            lastLogin:     null,
            mastery:       {},
            badges:        [],
            inviteCode:    generateInviteCode(username),
            invitedBy:     null,
            inviteCount:   0,
            notifications: [],
            role:          'user',
            disabled:      false
        }, existing);

        // Ensure role cannot be accidentally elevated by repair
        if (repaired.role !== 'admin') repaired.role = 'user';

        const batch = writeBatch(fbDb);
        batch.set(doc(fbDb, 'users', uid), repaired);
        batch.set(doc(fbDb, 'leaderboard', uid), {
            username:   repaired.username,
            avatar:     repaired.avatar,
            high:       Number(repaired.high)       || 0,
            totalScore: Number(repaired.totalScore) || 0,
            streak:     Number(repaired.streak)     || 0,
            badges:     repaired.badges             || []
        });

        // Also ensure the usernames reservation exists
        const unameLower = username.toLowerCase();
        const unameSnap  = await getDoc(doc(fbDb, 'usernames', unameLower));
        if (!unameSnap.exists()) {
            batch.set(doc(fbDb, 'usernames', unameLower), {
                uid,
                hint: repaired.hint || '',
                displayUsername: username
            });
        }

        await batch.commit();
        showToast(username + '\'s account has been repaired ✅. Ask them to try logging in again.', 'success', 5000);
        adminLoadPlayers();

    } catch (err) {
        showToast('Could not repair account: ' + (err.message || 'unknown error'), 'error', 5000);
    }
}

async function adminToggleDisable(uid, username, currentlyDisabled) {
    if (!isAdmin()) { showToast('Access denied.', 'error'); return; }
    if (!confirm((currentlyDisabled ? 'Enable' : 'Disable') + ' account for ' + username + '?')) return;

    try {
        const snap = await getDoc(doc(fbDb, 'users', uid));
        if (!snap.exists()) { showToast('User not found.', 'error'); return; }
        const data = snap.data();
        await setDoc(doc(fbDb, 'users', uid), Object.assign({}, data, { disabled: !currentlyDisabled }));
        showToast(username + ' has been ' + (currentlyDisabled ? 'enabled ✅' : 'disabled 🚫'), 'success', 3000);
        adminLoadPlayers();
    } catch (err) {
        showToast('Could not update account.', 'error');
    }
}

async function adminPromote(uid, username) {
    if (!isAdmin()) { showToast('Access denied.', 'error'); return; }
    if (!confirm('Promote ' + username + ' to Admin? They will see the Admin Panel.')) return;
    try {
        const snap = await getDoc(doc(fbDb, 'users', uid));
        if (!snap.exists()) return;
        await setDoc(doc(fbDb, 'users', uid), Object.assign({}, snap.data(), { role: 'admin' }));
        showToast(username + ' is now an Admin 🛡️', 'success', 3000);
        adminLoadPlayers();
    } catch (err) {
        showToast('Could not promote user.', 'error');
    }
}

async function adminDemote(uid, username) {
    if (!isAdmin()) { showToast('Access denied.', 'error'); return; }
    if (!confirm('Remove admin role from ' + username + '?')) return;
    try {
        const snap = await getDoc(doc(fbDb, 'users', uid));
        if (!snap.exists()) return;
        await setDoc(doc(fbDb, 'users', uid), Object.assign({}, snap.data(), { role: 'user' }));
        showToast(username + ' is now a regular user.', 'info', 3000);
        adminLoadPlayers();
    } catch (err) {
        showToast('Could not demote user.', 'error');
    }
}

async function adminResetProgress(uid, username) {
    if (!isAdmin()) { showToast('Access denied.', 'error'); return; }
    if (!confirm('Reset ALL progress for ' + username + '? This cannot be undone.')) return;
    try {
        const snap = await getDoc(doc(fbDb, 'users', uid));
        if (!snap.exists()) return;
        const data = snap.data();
        await setDoc(doc(fbDb, 'users', uid), Object.assign({}, data, {
            high: 0, totalScore: 0, streak: 0, mastery: {}, badges: [], notifications: []
        }));
        // FIX: also reset the leaderboard doc so the reset is reflected immediately
        await setDoc(doc(fbDb, 'leaderboard', uid), {
            username:   data.username || '',
            avatar:     data.avatar   || '👤',
            high:       0,
            totalScore: 0,
            streak:     0,
            badges:     []
        });
        showToast(username + "'s progress has been reset.", 'info', 3000);
        adminLoadPlayers();
    } catch (err) {
        showToast('Could not reset progress.', 'error');
    }
}

async function adminDeleteUser(uid, username) {
    if (!isAdmin()) { showToast('Access denied.', 'error'); return; }
    if (!confirm('Permanently DELETE ' + username + '? This removes all their data and cannot be undone.')) return;
    if (!confirm('Are you absolutely sure? This is irreversible.')) return;
    try {
        const batch = writeBatch(fbDb);
        batch.delete(doc(fbDb, 'users',       uid));
        batch.delete(doc(fbDb, 'leaderboard', uid));
        // FIX: use lowercase key — matches how usernames are stored during registration
        batch.delete(doc(fbDb, 'usernames',   username.toLowerCase()));
        await batch.commit();

        // NOTE: The Firebase Auth account itself cannot be deleted from the
        // client SDK without the user being signed in as that account.
        // Full deletion requires the Firebase Admin SDK in a Cloud Function.
        // The user can no longer access data, but may still be able to log in
        // and will hit loadUserDoc → null → forced sign-out.
        showToast(username + ' has been deleted. ⚠️ Their Auth account requires manual removal via Firebase Console.', 'info', 6000);
        adminLoadPlayers();
    } catch (err) {
        showToast('Could not delete user.', 'error');
    }
}

/* ================================================================
   ADMIN BROADCAST
   FIX 1: isAdmin() guard added.
   FIX 2: Message length capped at LIMITS.MSG_MAX.
   FIX 3: Message is stored as plain text — when rendered in
          fbLoadChallengeBanner() it now uses textContent,
          so no HTML injection is possible even if msg contains tags.
   ================================================================ */
async function adminBroadcast() {
    if (!isAdmin()) { showToast('Access denied.', 'error'); return; }

    const raw = document.getElementById('broadcast-msg').value.trim();
    if (!raw) { showToast('Please type a message first.', 'error'); return; }

    // FIX: cap length before storing
    const msg = raw.slice(0, LIMITS.MSG_MAX);

    if (!confirm('Send this notification to ALL players?\n\n"' + msg + '"')) return;

    try {
        const snap = await getDocs(collection(fbDb, 'users'));
        const batch = [];
        snap.forEach(function(d) { batch.push({ id: d.id, data: d.data() }); });

        var sent = 0;
        for (var i = 0; i < batch.length; i++) {
            const u      = batch[i];
            // FIX: skip deleted accounts
            if (u.data._deleted) continue;
            const notifs = (u.data.notifications || []);
            notifs.unshift({ msg: '📢 ' + msg, seen: false, ts: Date.now() });
            await setDoc(doc(fbDb, 'users', u.id), Object.assign({}, u.data, {
                notifications: notifs.slice(0, 10)
            }));
            sent++;
        }

        document.getElementById('broadcast-msg').value = '';
        showToast('Notification sent to ' + sent + ' players! 📢', 'success', 4000);

    } catch (err) {
        showToast('Could not send notification.', 'error');
    }
}

/* ================================================================
   EXPOSE TO window FOR HTML onclick= HANDLERS
   Note: Only UI navigation functions are exposed. All admin
   functions are now wired with addEventListener inside
   adminRenderPlayers so they no longer need window exposure —
   but are kept here to avoid breaking any HTML onclick attributes
   you may have in index.html. The isAdmin() guard inside each
   function is the real protection.
   ================================================================ */
window.showAdmin           = showAdmin;
window.adminBroadcast      = adminBroadcast;
window.adminFilterPlayers  = adminFilterPlayers;
window.adminToggleDisable  = adminToggleDisable;
window.adminPromote        = adminPromote;
window.adminDemote         = adminDemote;
window.adminResetProgress  = adminResetProgress;
window.adminRepairAccount  = adminRepairAccount;
window.adminDeleteUser     = adminDeleteUser;
window.handleAuth          = handleAuth;
window.setAuthMode         = setAuthMode;
window.toggleTheme         = toggleTheme;
window.showMain            = showMain;
window.backToMain          = backToMain;
window.showSubMenu         = showSubMenu;
window.showSubSubMenu      = showSubSubMenu;
window.startQuiz           = startQuiz;
window.handleAnswer        = handleAnswer;
window.endQuiz             = endQuiz;
window.finishAndReturn     = finishAndReturn;
window.showLeaderboard     = showLeaderboard;
window.showTrophies        = showTrophies;
window.showSettings        = showSettings;
window.updateSettings      = updateSettings;
window.resetData           = resetData;
window.showShare           = showShare;
window.copyInviteCode      = copyInviteCode;
window.copyQuizLink        = copyQuizLink;
window.nativeShare         = nativeShare;
window.shareScore          = shareScore;
window.challengeFromResult = challengeFromResult;
window.acceptChallenge     = acceptChallenge;
window.fbSendChallenge     = fbSendChallenge;
window.logout              = logout;
window.showToast           = showToast;
window.toggleCustomFile    = toggleCustomFile;
window.handleImageUpload   = handleImageUpload;

/* ================================================================
   PHONE BACK BUTTON
   Adds one history step per screen level, so "back" goes up a level.
   ================================================================ */
(function() {
    const screens = Array.from(document.querySelectorAll('#app-container > .section'));
    const visible = function() {
        const el = screens.find(function(s) { return !s.classList.contains('hidden'); });
        return el ? el.id : null;   // null while a screen is still loading
    };
    const levelOf = function(id) {
        if (!id || id === 'auth-s' || id === 'main-s') return 0;
        if (id === 'sub-s') return document.getElementById('sub-title').innerText === currentCat ? 1 : 2;
        if (id === 'game-s') return 3;
        if (id === 'res-s') return 2;
        return 1;                   // leaderboard, settings, trophies, share, admin
    };
    const step = function() { return (history.state && history.state.level) || 0; };

    const observer = new MutationObserver(function() {
        const level = levelOf(visible());
        for (let n = step() + 1; n <= level; n++) history.pushState({ level: n }, '');
    });
    screens.concat(document.getElementById('sub-title')).forEach(function(el) {
        observer.observe(el, { attributes: true, childList: true });
    });

    window.addEventListener('popstate', function() {
        const id = visible();
        if (id === 'game-s') endQuiz();                 // same as the Stop button
        else if (id === 'res-s') showSubMenu(currentCat);
        else if (id === 'sub-s' && levelOf(id) === 2) showSubMenu(currentCat);
        else if (id === 'auth-s') setAuthMode('login');
        else if (id && id !== 'main-s') backToMain();
        else if (step() > 0) history.back();            // skip leftover steps
    });
})();
