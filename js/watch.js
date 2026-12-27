// 获取当前URL的参数，校验同源返回地址后立即跳转至 player.html
(function () {
    function sanitizeSameOriginUrl(rawUrl) {
        if (!rawUrl || typeof rawUrl !== 'string') return '/';
        try {
            const parsed = new URL(rawUrl, window.location.origin);
            if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === window.location.origin) {
                return parsed.href;
            }
        } catch {}
        return '/';
    }

    const currentParams = new URLSearchParams(window.location.search);
    const playerUrlObj = new URL('player.html', window.location.origin);

    currentParams.forEach((value, key) => {
        playerUrlObj.searchParams.set(key, value);
    });

    const referrer = document.referrer;
    const backUrl = currentParams.get('back');

    let returnUrl = '/';
    if (backUrl) {
        try {
            returnUrl = sanitizeSameOriginUrl(decodeURIComponent(backUrl));
        } catch {
            returnUrl = sanitizeSameOriginUrl(backUrl);
        }
    } else if (referrer && referrer.trim() !== '') {
        returnUrl = sanitizeSameOriginUrl(referrer);
    }

    if (!playerUrlObj.searchParams.has('returnUrl')) {
        // URLSearchParams.set 会自动编码，不再额外 encodeURIComponent 避免双重编码
        playerUrlObj.searchParams.set('returnUrl', returnUrl);
    } else {
        playerUrlObj.searchParams.set('returnUrl', sanitizeSameOriginUrl(playerUrlObj.searchParams.get('returnUrl')));
    }

    try {
        localStorage.setItem('lastPageUrl', returnUrl);
        if (returnUrl.includes('/s=') || returnUrl.includes('?s=')) {
            localStorage.setItem('cameFromSearch', 'true');
            localStorage.setItem('searchPageUrl', returnUrl);
        }
    } catch {}

    const finalPlayerUrl = playerUrlObj.toString();
    const manualRedirect = document.getElementById('manual-redirect');
    if (manualRedirect) {
        manualRedirect.href = finalPlayerUrl;
    }

    window.location.replace(finalPlayerUrl);
})();