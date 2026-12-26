// 本地版本信息显示（已移除失效的外部 ghfast.top / raw.githubusercontent.com 版本检查请求）

function formatVersion(versionString) {
    if (!versionString) {
        return '未知版本';
    }
    const cleanedString = versionString.trim();
    if (cleanedString.length === 12 && /^\d+$/.test(cleanedString)) {
        const year = cleanedString.substring(0, 4);
        const month = cleanedString.substring(4, 6);
        const day = cleanedString.substring(6, 8);
        const hour = cleanedString.substring(8, 10);
        const minute = cleanedString.substring(10, 12);
        return `${year}-${month}-${day} ${hour}:${minute}`;
    }
    return cleanedString;
}

async function getLocalVersion() {
    try {
        const response = await fetch('/VERSION.txt');
        if (response.ok) {
            const text = (await response.text()).trim();
            if (text) return text;
        }
    } catch (e) {
        // 忽略错误，回退到 SITE_CONFIG.version
    }
    return (typeof SITE_CONFIG !== 'undefined' && SITE_CONFIG.version) ? SITE_CONFIG.version : '优化版';
}

function displayVersionElement(element) {
    const footerElement = document.querySelector('.footer p.text-gray-500.text-sm');
    if (footerElement) {
        footerElement.insertAdjacentElement('afterend', element);
    } else {
        const footer = document.querySelector('.footer .container');
        if (footer && footer.querySelector('div')) {
            footer.querySelector('div').appendChild(element);
        }
    }
}

async function addVersionInfoToFooter() {
    const current = await getLocalVersion();
    const versionElement = document.createElement('p');
    versionElement.className = 'text-gray-500 text-sm mt-1 text-center md:text-left';
    versionElement.innerHTML = `版本: ${formatVersion(current)} <span class="text-green-500">(性能优化版)</span>`;
    displayVersionElement(versionElement);
}

document.addEventListener('DOMContentLoaded', addVersionInfoToFooter);
