(function() {
    const linkKey = (href) => {
        let url;
        try { url = new URL(href); } catch { return null; }
        if (/\/novel\/show\.php\/?$/.test(url.pathname)) {
            const id = url.searchParams.get('id');
            if (!id) return null;
            url.search = new URLSearchParams({ id }).toString();
        } else if (/\/(?:novels|posts)\/[^/]+\/?$/.test(url.pathname)) {
            url.search = '';
        } else {
            return null;
        }
        url.hash = '';
        return url.href;
    };
    const text = (element) => (element.textContent || '').trim();
    const rows = new Map();
    for (const link of document.querySelectorAll('a[href]')) {
        const key = linkKey(link.href);
        if (!key) continue;
        const row = rows.get(key) || { href: link.href, title: '', author: '' };
        if (text(link).length > row.title.length) row.title = text(link);
        let box = link.parentElement;
        for (let depth = 0; box && depth < 8 && !row.author; depth += 1, box = box.parentElement) {
            const links = new Set([...box.querySelectorAll('a[href]')].map((other) => linkKey(other.href)).filter(Boolean));
            if (links.size > 1) break;
            const author = [...box.querySelectorAll('a[href*="/users/"], a[href*="/@"]')].find(text);
            if (author) row.author = text(author);
        }
        rows.set(key, row);
        if (rows.size >= 1000) break;
    }
    return [...rows.values()];
})()
