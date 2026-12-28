// Paste your Google Drive file ID here. The prompt stays hidden until you do.
const APK_FILE_ID = '14Br_I6G2g_MkgFGnuYNKJ3OBIWdVFSPO';

if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(function() {});
}

(function() {
    const box = document.getElementById('app-prompt');
    const installed = matchMedia('(display-mode: standalone)').matches ||
                      document.referrer.startsWith('android-app://');
    let dismissed = false;
    try { dismissed = localStorage.getItem('medlab_hide_app_prompt') === '1'; } catch (e) {}

    // APKs only run on Android
    if (APK_FILE_ID === 'YOUR_FILE_ID' || installed || dismissed || !/Android/i.test(navigator.userAgent)) return;

    document.getElementById('app-download').href =
        'https://drive.google.com/uc?export=download&id=' + APK_FILE_ID;
    box.classList.remove('hidden');
    document.getElementById('app-later').onclick = function() {
        box.classList.add('hidden');
        try { localStorage.setItem('medlab_hide_app_prompt', '1'); } catch (e) {}
    };
})();
