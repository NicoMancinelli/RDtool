const Scanner = {
    _xrayTimer: null,
    _scanTimer: null,
    _pageRefreshTimer: null,
    _observer: null,
    _navigationPoll: null,
    _onNavigation: null,
    _visibilityHandler: null,
    _selectionChangeHandler: null,
    _selectionClickHandler: null,
    _selectionTimer: null,
    _historyHooks: null,
    _linksScannedThisPass: 0,
    _HOST_RE: /^(?:https?|magnet):\/\/([^/]+)/i,
    _hostDlCheckToken: 0,
    _hostDlCheckUrl: '',
    _selectedHostDlUrl: null,

    // Releases page-lifetime work installed by init(). This makes reinitializing
    // the script safe in test harnesses and on pages that hot-reload it.
    destroy() {
        if (this._observer) {
            this._observer.disconnect();
            this._observer = null;
        }
        if (this._scanTimer) { clearTimeout(this._scanTimer); this._scanTimer = null; }
        if (this._pageRefreshTimer) { clearTimeout(this._pageRefreshTimer); this._pageRefreshTimer = null; }
        if (this._selectionTimer) { clearTimeout(this._selectionTimer); this._selectionTimer = null; }
        if (State.cacheCheckTimer) { clearTimeout(State.cacheCheckTimer); State.cacheCheckTimer = null; }
        if (this._navigationPoll) { clearInterval(this._navigationPoll); this._navigationPoll = null; }
        if (this._onNavigation) {
            window.removeEventListener('popstate', this._onNavigation);
            window.removeEventListener('hashchange', this._onNavigation);
            this._onNavigation = null;
        }
        if (this._visibilityHandler) {
            document.removeEventListener('visibilitychange', this._visibilityHandler);
            this._visibilityHandler = null;
        }
        if (this._selectionChangeHandler) {
            document.removeEventListener('selectionchange', this._selectionChangeHandler);
            this._selectionChangeHandler = null;
        }
        if (this._selectionClickHandler) {
            document.removeEventListener('click', this._selectionClickHandler);
            this._selectionClickHandler = null;
        }
        if (this._historyHooks) {
            const { pushState, replaceState, wrappedPushState, wrappedReplaceState } = this._historyHooks;
            // Do not clobber a later wrapper installed by the host page.
            if (history.pushState === wrappedPushState) history.pushState = pushState;
            if (history.replaceState === wrappedReplaceState) history.replaceState = replaceState;
            this._historyHooks = null;
        }
    },

    init() {
        if (!State.apiKey) return;
        // init can be called again by a test harness or an SPA integration.
        // Tear down the previous generation before registering replacements.
        this.destroy();

        // Fetch hosts (parallel — independent calls, no data dependency)
        const useApiRegex = State.settings.useApiHostRegex;
        Promise.all([
            API.get('/hosts/domains').then(({ ok, data }) => {
                if (ok && Array.isArray(data)) {
                    State.dynamicHosts = data;
                    State.hostsUpdatedAt = Date.now();
                    State.hostsFetchFailed = false;
                    GM_setValue('rd_dynamic_hosts', JSON.stringify(data));
                    GM_setValue('rd_hosts_updated_at', String(State.hostsUpdatedAt));
                    Config.hostRegex = Config.getActiveRegex();
                } else {
                    State.hostsFetchFailed = true;
                }
                if (Tabs.Settings && Tabs.Settings._updateHostsIndicator) Tabs.Settings._updateHostsIndicator();
                Scanner._updatePageActionBar();
            }),
            API.get('/hosts/status').then(({ ok, data }) => {
                if (ok && data) State.liveHosts = data;
            }),
            useApiRegex ? API.getHostsRegex().then(({ ok, data }) => {
                if (ok && data) {
                    const compiled = Config.compileApiHostRegex(data);
                    if (compiled) {
                        State.apiHostRegex = compiled;
                        Config.hostRegex = Config.getActiveRegex();
                    }
                }
                Scanner._updatePageActionBar();
            }) : Promise.resolve(),
            useApiRegex ? API.getHostsRegexFolder().then(({ ok, data }) => {
                if (ok && data) {
                    // Folder regex is informational / future use; accept array or {regex}.
                    const compiled = Config.compileApiHostRegex(data);
                    if (compiled) State.apiHostRegexFolder = compiled;
                    else if (data && data.regex) State.apiHostRegexFolder = data.regex;
                }
            }) : Promise.resolve()
        ]).catch(() => { /* individual failures already handled above */ });

        // MutationObserver — page-lifetime observer. Single registration in init(),
        // paired with destroy() for symmetry. Currently never destroyed (Tampermonkey
        // owns the page lifecycle), but the ref is kept so a future HMR / SPA
        // route-switch path can disconnect without re-grepping — see HER-117.
        this._observer = new MutationObserver((mutations) => this._handleMutations(mutations));
        if (document.body) {
            this._observer.observe(document.body, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['href']
            });
        }

        // SPA navigation detection — history monkey-patch can throw on
        // restricted / opaque origins; fall back to polling alone.
        State.lastUrl = location.href;
        const onNav = () => {
            if (document.hidden) return;
            if (location.href === State.lastUrl) return;
            State.lastUrl = location.href;
            State.scannedLinksMap.clear();
            State.processedUrls.clear();
            State.pageCollapsedDomains.clear();
            Scanner._selectedHostDlUrl = null;
            document.querySelectorAll('.rd-inline-icon').forEach(el => el.remove());
            document.querySelectorAll('.rd-processed').forEach(el => el.classList.remove('rd-processed'));
            document.querySelectorAll('[data-rd-scanned]').forEach(el => el.removeAttribute('data-rd-scanned'));
            Scanner.removePageActionBar();
            UI.updateBadge(0);
            UI.updateFabVisibility();
            this.scanPage();
            this._updatePageActionBar();
        };
        this._onNavigation = onNav;
        window.addEventListener('popstate', onNav);
        window.addEventListener('hashchange', onNav);
        try {
            const origPush = history.pushState;
            const origReplace = history.replaceState;
            const wrappedPushState = function() { origPush.apply(this, arguments); onNav(); };
            const wrappedReplaceState = function() { origReplace.apply(this, arguments); onNav(); };
            history.pushState = wrappedPushState;
            history.replaceState = wrappedReplaceState;
            this._historyHooks = { pushState: origPush, replaceState: origReplace, wrappedPushState, wrappedReplaceState };
        } catch (e) {
            console.warn('[RD Suite] SPA history hooks unavailable:', e);
        }
        this._navigationPoll = setInterval(onNav, 2000);

        // Mutations received while hidden are intentionally ignored to avoid
        // background DOM work. Catch up once on return instead of waiting for
        // the next page mutation (which may never happen on static pages).
        this._visibilityHandler = () => {
            if (document.hidden) {
                if (this._scanTimer) { clearTimeout(this._scanTimer); this._scanTimer = null; }
                return;
            }
            onNav();
            this.scanPage();
            this._updatePageActionBar();
        };
        document.addEventListener('visibilitychange', this._visibilityHandler);

        // Initial scan
        this.scanPage();
        this._updatePageActionBar();

        // Selection tooltip
        this._initSelectionTooltip();
    },

    scanPage() {
        if (document.hidden) return;
        this._scanDocument(document);
        // Deep scan iframes if enabled
        if (State.settings.deepScan) {
            document.querySelectorAll('iframe').forEach(iframe => {
                try {
                    const iframeDoc = iframe.contentDocument || iframe.contentWindow.document;
                    if (iframeDoc) this._scanDocument(iframeDoc);
                } catch(e) { /* cross-origin, skip */ }
            });
        }
    },

    _scanDocument(doc) {
        let newFound = false;
        const maxPerPass = Math.max(20, parseInt(State.settings.maxLinksPerScan, 10) || 150);
        this._linksScannedThisPass = 0;
        // Mark every inspected anchor, including irrelevant links. Previously
        // a page with many ordinary navigation links re-scanned the same first
        // `maxLinksPerScan` anchors after every mutation and could never reach
        // a supported link later in the document.
        const links = doc.querySelectorAll('a:not([data-rd-scanned])');
        let pageUrlNoHash = '';
        try {
            pageUrlNoHash = ((doc.defaultView || window).location.href || '').split('#')[0];
        } catch (_) { /* opaque origin */ }
        for (let i = 0; i < links.length; i++) {
            if (this._linksScannedThisPass >= maxPerPass) break;
            const link = links[i];
            this._linksScannedThisPass++;
            link.dataset.rdScanned = 'true';

            // Use the raw attribute — link.href resolves "#" to the current
            // page URL, which on host file pages matches /file/… and paints ⚡
            // on every Free/Premium/Download button.
            const rawHref = link.getAttribute('href');
            if (!Scanner.isScannableHref(rawHref)) continue;

            let url = link.href;
            let text = (link.innerText || '').trim() || url;
            if (!url) continue;
            if (!/^(https?:|magnet:)/i.test(url)) continue;

            // Same-document links (logo → current file, empty href, etc.)
            if (pageUrlNoHash && url.split('#')[0] === pageUrlNoHash) continue;

            if (url.startsWith('magnet:')) {
                link.classList.add('rd-processed');
                if (State.settings.inlinePageIcons !== false) {
                    const icon = this.injectIcon(link, '\u{1F9F2}', () => {
                        if (State.settings.openDashboardOnMagnet) UI.toggleDashboard(true);
                        addMagnet(url);
                    }, url);
                    this.checkMagnetCache(url, icon);
                    if (State.settings.hijack) {
                        link.addEventListener('click', (e) => { e.preventDefault(); addMagnet(url); });
                    }
                }
                if (!State.scannedLinksMap.has(url)) {
                    State.scannedLinksMap.set(url, { type: 'magnet', text: text.substring(0, 45) });
                }
                newFound = true;
            } else if (/\.torrent(\?|#|$)/i.test(url.split('#')[0])) {
                link.classList.add('rd-processed');
                if (State.settings.inlinePageIcons !== false) {
                    const icon = this.injectIcon(link, '\u{1F4E5}', () => {
                        addTorrentFromUrl(url);
                    }, url);
                    if (State.settings.hijack) {
                        link.addEventListener('click', (e) => {
                            if (!e.ctrlKey && !e.metaKey) {
                                e.preventDefault();
                                addTorrentFromUrl(url);
                            }
                        });
                    }
                }
                if (!State.scannedLinksMap.has(url)) {
                    State.scannedLinksMap.set(url, { type: 'torrent', text: text.substring(0, 45) });
                }
                newFound = true;
            } else if (Config.hostRegex && Config.hostRegex.test(url) && !link.querySelector('img')) {
                link.classList.add('rd-processed');
                // Check host status
                const hostMatch = url.match(Scanner._HOST_RE);
                if (!hostMatch) continue;
                const hostDomain = hostMatch[1].replace(/^www\./, '');
                const hostObj = Object.values(State.liveHosts).find(h => hostDomain.includes(h.id) || hostDomain.includes((h.name || '').toLowerCase()));
                const isDown = hostObj && hostObj.status === 'down';

                if (State.settings.inlinePageIcons !== false) {
                    if (isDown) {
                        this.injectIcon(link, '\u274C', () => UI.showToast((hostObj.name || hostDomain) + ' is offline', 'error'), url, 'error');
                    } else {
                        const icon = this.injectIcon(link, '\u26A1', () => {
                            UI.openTab('links', () => unrestrictLinkOrFolder(url));
                        }, url);
                        // X-ray tooltip on hover
                        this._setupXray(icon, url);
                        // Hijack
                        if (State.settings.hijack) {
                            link.addEventListener('click', (e) => {
                                if (!e.ctrlKey && !e.metaKey) {
                                    e.preventDefault();
                                    UI.openTab('links', () => unrestrictLinkOrFolder(url));
                                }
                            });
                        }
                    }
                }
                if (!State.scannedLinksMap.has(url)) {
                    State.scannedLinksMap.set(url, { type: 'host', text: text.substring(0, 45) });
                }
                newFound = true;
            }
        }
        if (newFound) {
            UI.updateBadge(State.scannedLinksMap.size);
            this._updatePageActionBar();
            UI.updateFabVisibility();
            if (State.currentTab === 'page' && State.isExpanded) {
                clearTimeout(this._pageRefreshTimer);
                this._pageRefreshTimer = setTimeout(() => Tabs.Page.refresh(), 400);
            }
        }
        // Continue a capped pass in small slices. This both finds links beyond
        // a large page's navigation chrome and yields between slices so the
        // scanner does not monopolize the main thread.
        if (this._linksScannedThisPass >= maxPerPass && links.length > this._linksScannedThisPass) {
            this._scheduleScan(50);
        }
    },

    _scheduleScan(delay = 300) {
        if (document.hidden) return;
        if (this._scanTimer) clearTimeout(this._scanTimer);
        this._scanTimer = setTimeout(() => {
            this._scanTimer = null;
            if (!document.hidden) this.scanPage();
        }, delay);
    },

    _handleMutations(mutations) {
        if (document.hidden) return;
        // SPAs commonly recycle anchors and update just href. Re-open an
        // inspected anchor in that case so it can be classified against its
        // new destination rather than remaining permanently skipped.
        for (const mutation of mutations) {
            if (mutation.type !== 'attributes' || mutation.attributeName !== 'href') continue;
            const link = mutation.target;
            if (link && link.tagName === 'A') {
                link.removeAttribute('data-rd-scanned');
                link.classList.remove('rd-processed');
                const icon = link.nextElementSibling;
                if (icon && icon.classList.contains('rd-inline-icon')) icon.remove();
            }
        }
            this._scheduleScan(300);
    },

    /** Current page URL without hash fragment. */
    getPageUrl() {
        try {
            return (location.href || '').split('#')[0];
        } catch (_) {
            return '';
        }
    },

    /** True when the open tab is itself a supported host file link. */
    isHostFilePageUrl(url) {
        if (!url || !Config.hostRegex) return false;
        const clean = url.split('#')[0];
        if (!/^https?:/i.test(clean)) return false;
        return Config.hostRegex.test(clean);
    },

    /** True when the page has something RD can act on (host / magnet / torrent). */
    hasPageActionableContent() {
        if (this.isHostFilePageUrl(this.getPageUrl())) return true;
        return State.scannedLinksMap.size > 0;
    },

    /** Ordered list of host download targets (current file page first, then scanned). */
    getHostDownloadUrls() {
        const urls = [];
        const pageUrl = this.getPageUrl();
        if (this.isHostFilePageUrl(pageUrl)) urls.push(pageUrl);
        for (const [url, data] of State.scannedLinksMap) {
            if (data.type === 'host' && !urls.includes(url)) urls.push(url);
        }
        return urls;
    },

    /** True when a host-file download button should be offered. */
    hasHostDownloadTarget() {
        return this.getHostDownloadUrls().length > 0;
    },

    /** URL for the fixed page download button (selected, or first available). */
    getPrimaryHostDownloadUrl() {
        const urls = this.getHostDownloadUrls();
        if (!urls.length) {
            this._selectedHostDlUrl = null;
            return null;
        }
        if (this._selectedHostDlUrl && urls.includes(this._selectedHostDlUrl)) {
            return this._selectedHostDlUrl;
        }
        this._selectedHostDlUrl = urls[0];
        return urls[0];
    },

    cycleHostDownloadUrl(delta) {
        const urls = this.getHostDownloadUrls();
        if (urls.length < 2) return this.getPrimaryHostDownloadUrl();
        const current = this.getPrimaryHostDownloadUrl();
        let idx = Math.max(0, urls.indexOf(current));
        idx = (idx + delta + urls.length) % urls.length;
        this._selectedHostDlUrl = urls[idx];
        this._hostDlCheckUrl = '';
        this._updatePageActionBar();
        return this._selectedHostDlUrl;
    },

    /** Top-right bar: download (when host link) + expand into full widget. */
    _updatePageActionBar() {
        if (!State.apiKey || !this.hasPageActionableContent() || State.isExpanded) {
            this.removePageActionBar();
            UI.updateFabVisibility();
            return;
        }

        let bar = document.getElementById('rd-page-action-bar');
        if (!bar) {
            bar = DOM.create('div', { id: 'rd-page-action-bar', className: 'rd-page-action-bar' });
            document.body.appendChild(bar);
        }

        const hostUrls = this.getHostDownloadUrls();
        const showDownload = State.settings.hostPageDownloadButton !== false && hostUrls.length > 0;
        const url = showDownload ? this.getPrimaryHostDownloadUrl() : null;

        let cycleBtn = document.getElementById('rd-host-dl-cycle');
        let dlBtn = document.getElementById('rd-host-dl-btn');
        if (showDownload && url) {
            const hostMatch = url.match(Scanner._HOST_RE);
            const hostDomain = hostMatch ? hostMatch[1].replace(/^www\./, '') : '';
            const hostObj = hostDomain
                ? Object.values(State.liveHosts).find(h => hostDomain.includes(h.id) || hostDomain.includes((h.name || '').toLowerCase()))
                : null;
            const isDown = hostObj && hostObj.status === 'down';
            const multi = hostUrls.length > 1;
            const idx = Math.max(0, hostUrls.indexOf(url));

            if (multi) {
                if (!cycleBtn) {
                    cycleBtn = DOM.create('button', {
                        id: 'rd-host-dl-cycle',
                        className: 'rd-host-dl-cycle',
                        type: 'button',
                        title: 'Next host link',
                        onClick: (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            Scanner.cycleHostDownloadUrl(1);
                        }
                    });
                }
                cycleBtn.textContent = (idx + 1) + '/' + hostUrls.length;
                cycleBtn.title = 'Switch host link (' + (idx + 1) + ' of ' + hostUrls.length + ') — click for next';
                bar.appendChild(cycleBtn);
            } else if (cycleBtn) {
                cycleBtn.remove();
            }

            if (!dlBtn) {
                dlBtn = DOM.create('button', {
                    id: 'rd-host-dl-btn',
                    className: 'rd-host-dl-btn',
                    type: 'button',
                    title: 'Unrestrict this file with Real-Debrid',
                    onClick: (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        Scanner._onHostPageDownloadClick();
                    }
                }, [
                    DOM.create('span', { className: 'rd-host-dl-status', dataset: { status: 'checking' }, title: 'Checking link…' }),
                    DOM.create('span', { className: 'rd-host-dl-icon', textContent: '\u26A1' }),
                    DOM.create('span', { className: 'rd-host-dl-label' }, [
                        DOM.create('span', { className: 'rd-host-dl-label-full', textContent: 'Download via RD' }),
                        DOM.create('span', { className: 'rd-host-dl-label-short', textContent: 'Download' })
                    ])
                ]);
            }

            dlBtn.dataset.linkUrl = url;
            dlBtn.classList.toggle('rd-offline', !!isDown);

            if (isDown) {
                this._setHostDownloadStatus(dlBtn, 'offline', ((hostObj && hostObj.name) || hostDomain) + ' is offline');
            } else {
                this._refreshHostDownloadCheck(url);
            }
            bar.appendChild(dlBtn);
        } else {
            if (cycleBtn) cycleBtn.remove();
            if (dlBtn) {
                dlBtn.remove();
                this._hostDlCheckUrl = '';
                this._hostDlCheckToken++;
            }
        }

        let expandBtn = document.getElementById('rd-page-expand-btn');
        if (!expandBtn) {
            expandBtn = DOM.create('button', {
                id: 'rd-page-expand-btn',
                className: 'rd-page-expand-btn',
                type: 'button',
                title: 'Open RD Suite',
                onClick: (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (State.scannedLinksMap.size > 0) {
                        UI.openTab(Config.TAB_KEYS.PAGE);
                    } else {
                        UI.toggleDashboard(true);
                    }
                }
            }, [
                DOM.create('span', { className: 'rd-page-expand-icon', textContent: '\u2922' }),
                DOM.create('span', { className: 'rd-page-expand-badge', id: 'rd-page-expand-badge', textContent: '' })
            ]);
        }

        const count = State.scannedLinksMap.size;
        const expandBadge = expandBtn.querySelector('#rd-page-expand-badge');
        if (expandBadge) {
            expandBadge.textContent = count > 0 ? (count > 99 ? '99+' : String(count)) : '';
            expandBadge.classList.toggle('visible', count > 0);
        }
        expandBtn.title = count > 0 ? 'Open RD Suite (' + count + ' link' + (count === 1 ? '' : 's') + ')' : 'Open RD Suite';
        bar.appendChild(expandBtn);

        UI.updateFabVisibility();
    },

    _updateHostPageButton() {
        this._updatePageActionBar();
    },

    /** Map /unrestrict/check response to button status. */
    _mapUnrestrictCheck(ok, data) {
        if (!ok || !data) return { status: 'error', detail: 'Could not verify link' };
        if (data.supported) {
            let detail = data.filename || 'Supported file';
            if (data.filesize) detail += ' \u2014 ' + formatBytes(data.filesize);
            return { status: 'valid', detail };
        }
        return { status: 'invalid', detail: 'Not supported or link unavailable' };
    },

    _setHostDownloadStatus(btn, status, detail) {
        if (!btn) return;
        let dot = btn.querySelector('.rd-host-dl-status');
        if (!dot) {
            dot = DOM.create('span', { className: 'rd-host-dl-status', 'aria-hidden': 'true' });
            btn.insertBefore(dot, btn.firstChild);
        }
        dot.dataset.status = status;
        const tips = {
            checking: 'Checking link with Real-Debrid…',
            valid: detail ? detail + ' — click to download' : 'Supported — ready to download',
            invalid: detail || 'Link not supported by Real-Debrid',
            offline: detail || 'Host is offline',
            error: detail || 'Could not verify link'
        };
        btn.title = tips[status] || 'Download via Real-Debrid';
        dot.title = btn.title;

        const blockBad = State.settings.blockInvalidDownloads !== false
            && (status === 'invalid' || status === 'offline' || status === 'error');
        if (!btn.classList.contains('rd-busy')) {
            btn.disabled = blockBad || status === 'offline';
            btn.classList.toggle('rd-offline', status === 'offline' || status === 'invalid' || status === 'error');
        }
    },

    async _refreshHostDownloadCheck(url) {
        if (!url) return;
        const btn = document.getElementById('rd-host-dl-btn');
        if (!btn || btn.dataset.linkUrl !== url) return;

        if (this._hostDlCheckUrl === url) {
            const cur = btn.querySelector('.rd-host-dl-status');
            if (cur && cur.dataset.status && cur.dataset.status !== 'checking') {
                this._setHostDownloadStatus(btn, cur.dataset.status, btn.title);
                return;
            }
        }
        this._hostDlCheckUrl = url;
        const token = ++this._hostDlCheckToken;

        this._setHostDownloadStatus(btn, 'checking');
        btn.disabled = true;

        const cachedStatus = State.pageLinkCache.get(url);
        if (cachedStatus === 'cached' && State.linkCheckCache.has(url)) {
            this._setHostDownloadStatus(btn, 'valid', State.linkCheckCache.get(url));
            return;
        }
        if (cachedStatus === 'uncached') {
            this._setHostDownloadStatus(btn, 'invalid', State.linkCheckCache.get(url) || 'Not supported or link unavailable');
            return;
        }

        const { ok, data } = await API.post('/unrestrict/check', { link: url });
        if (token !== this._hostDlCheckToken) return;
        if (!document.getElementById('rd-host-dl-btn') || btn.dataset.linkUrl !== url) return;

        const mapped = this._mapUnrestrictCheck(ok, data);
        if (mapped.status === 'valid') {
            State.pageLinkCache.set(url, 'cached');
            State.linkCheckCache.set(url, mapped.detail);
        } else if (mapped.status === 'invalid') {
            State.pageLinkCache.set(url, 'uncached');
            State.linkCheckCache.set(url, mapped.detail);
        }
        this._setHostDownloadStatus(btn, mapped.status, mapped.detail);
    },

    async _onHostPageDownloadClick() {
        const btn = document.getElementById('rd-host-dl-btn');
        const url = this.getPrimaryHostDownloadUrl();
        if (!url || (btn && (btn.disabled || btn.classList.contains('rd-busy')))) return;

        const labelFull = btn && btn.querySelector('.rd-host-dl-label-full');
        const labelShort = btn && btn.querySelector('.rd-host-dl-label-short');
        if (btn) {
            btn.classList.add('rd-busy');
            btn.disabled = true;
            if (labelFull) labelFull.textContent = 'Working\u2026';
            if (labelShort) labelShort.textContent = '\u2026';
        }

        try {
            await unrestrictLinkOrFolder(url);
        } finally {
            if (btn) {
                btn.classList.remove('rd-busy');
                if (labelFull) labelFull.textContent = 'Download via RD';
                if (labelShort) labelShort.textContent = 'Download';
                this._updatePageActionBar();
            }
        }
    },

    removePageActionBar() {
        const bar = document.getElementById('rd-page-action-bar');
        if (bar) bar.remove();
        this._hostDlCheckUrl = '';
        this._hostDlCheckToken++;
    },

    removeHostPageButton() {
        this.removePageActionBar();
    },

    /** Raw href attribute is scannable (not # / javascript: / empty). */
    isScannableHref(rawHref) {
        if (rawHref == null) return false;
        const href = String(rawHref).trim();
        if (!href || href === '#') return false;
        if (href.charAt(0) === '#') return false;
        if (/^(javascript|mailto|tel|data|blob):/i.test(href)) return false;
        return true;
    },

    injectIcon(target, text, handler, linkUrl, extraClass = '') {
        const icon = DOM.create('span', {
            className: 'rd-inline-icon ' + extraClass,
            textContent: text,
            dataset: { linkUrl: linkUrl || '' },
            title: extraClass === 'error' ? '' : 'Unrestrict (Right-click to copy)',
            onClick: (e) => { e.preventDefault(); e.stopPropagation(); handler(); },
            onContextmenu: (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (extraClass === 'error') return;
                const ogText = icon.textContent;
                icon.textContent = '\u23F3'; // hourglass
                if (text === '\u{1F9F2}') { // magnet
                    addMagnet(linkUrl, () => { icon.textContent = '\u2705'; setTimeout(() => icon.textContent = ogText, 1500); });
                } else {
                    unrestrictLinkOrFolder(linkUrl, true, null, (finalUrl) => {
                        if (finalUrl) UI.copyToClipboard(finalUrl);
                        icon.textContent = '\u{1F4CB}'; // clipboard
                        setTimeout(() => icon.textContent = ogText, 1500);
                    });
                }
            }
        });

        target.parentNode.insertBefore(icon, target.nextSibling);

        if (State.isMobile && extraClass !== 'error' && linkUrl) {
            addMobileLongPress(icon, [{
                label: 'File info',
                action: async () => {
                    if (linkUrl.startsWith('magnet:')) {
                        UI.showToast(icon.dataset.cache || 'Checking cache...');
                        return;
                    }
                    let info = State.linkCheckCache.get(linkUrl);
                    if (!info) {
                        const { ok, data } = await API.post('/unrestrict/check', { link: linkUrl });
                        if (ok && data && data.supported) {
                            info = data.filename + ' \u2014 ' + (data.filesize ? formatBytes(data.filesize) : 'Unknown');
                            State.linkCheckCache.set(linkUrl, info);
                            State.pageLinkCache.set(linkUrl, 'cached');
                        } else {
                            info = 'Unsupported or uncached';
                            State.pageLinkCache.set(linkUrl, 'uncached');
                        }
                    }
                    UI.showModal('Link Info', [DOM.create('div', { textContent: info, style: 'font-size:13px;' })], []);
                }
            }]);
        }

        // Magnet tooltip
        if (text === '\u{1F9F2}') {
            icon.addEventListener('mouseenter', () => { if (icon.dataset.cache) this._showTooltip(icon, icon.dataset.cache); });
            icon.addEventListener('mouseleave', () => this._hideTooltip());
        }

        return icon;
    },

    checkMagnetCache(magnetLink, iconElement) {
        const hashMatch = magnetLink.match(/xt=urn:btih:([a-zA-Z0-9]+)/i);
        if (!hashMatch) return;
        const hash = hashMatch[1].toLowerCase();
        State.magnetCacheQueue.push({ hash, el: iconElement, magnet: magnetLink });

        clearTimeout(State.cacheCheckTimer);
        State.cacheCheckTimer = setTimeout(async () => {
            if (State.magnetCacheQueue.length === 0) return;
            const batch = [...State.magnetCacheQueue];
            State.magnetCacheQueue = [];
            const hashes = batch.map(b => b.hash).join('/');
            const { ok, data } = await API.get('/torrents/instantAvailability/' + hashes);
            if (!ok || !data) return;
            batch.forEach(item => {
                const hostData = data[item.hash];
                const magnetUrl = item.magnet || item.el.dataset.linkUrl || '';
                if (hostData && hostData.rd && hostData.rd.length > 0) {
                    item.el.classList.add('cached');
                    item.el.textContent = '\u{1F7E2} \u{1F9F2}';
                    item.el.dataset.cache = 'Cached';
                    if (magnetUrl) State.pageLinkCache.set(magnetUrl, 'cached');
                } else {
                    item.el.classList.add('uncached');
                    item.el.textContent = '\u{1F7E1} \u{1F9F2}';
                    item.el.dataset.cache = 'Uncached';
                    if (magnetUrl) State.pageLinkCache.set(magnetUrl, 'uncached');
                }
            });
        }, 500);
    },

    _setupXray(icon, url) {
        let timer;
        icon.addEventListener('mouseenter', () => {
            if (icon.dataset.xray) return this._showTooltip(icon, icon.dataset.xray);
            if (State.linkCheckCache.has(url)) {
                icon.dataset.xray = State.linkCheckCache.get(url);
                return this._showTooltip(icon, icon.dataset.xray);
            }
            timer = setTimeout(async () => {
                const ogText = icon.textContent;
                icon.textContent = '\u23F3';
                const { ok, data } = await API.post('/unrestrict/check', { link: url });
                icon.textContent = ogText;
                if (ok && data && data.supported) {
                    const size = data.filesize ? formatBytes(data.filesize) : 'Unknown Size';
                    icon.dataset.xray = data.filename + ' \u2014 ' + size;
                } else {
                    icon.dataset.xray = 'Unsupported';
                }
                State.linkCheckCache.set(url, icon.dataset.xray);
                this._showTooltip(icon, icon.dataset.xray);
            }, 500);
        });
        icon.addEventListener('mouseleave', () => {
            clearTimeout(timer);
            this._hideTooltip();
        });
    },

    _showTooltip(el, text) {
        const tooltip = document.getElementById('rd-xray-tooltip');
        if (!tooltip) return;
        tooltip.textContent = text;
        const rect = el.getBoundingClientRect();
        tooltip.style.top = (rect.top + window.scrollY) + 'px';
        tooltip.style.left = (rect.left + window.scrollX + rect.width / 2) + 'px';
        tooltip.style.transform = 'translate(-50%, -100%)';
        tooltip.classList.add('visible');
    },

    _hideTooltip() {
        const tooltip = document.getElementById('rd-xray-tooltip');
        if (tooltip) tooltip.classList.remove('visible');
    },

    _initSelectionTooltip() {
        this._selectionChangeHandler = () => {
            if (!State.apiKey) return;
            clearTimeout(this._selectionTimer);
            this._selectionTimer = setTimeout(() => {
            const sel = window.getSelection();
            const rawText = (sel.toString() || '').trim();
            const decoded = decodeBase64Heuristic(rawText);
            const selTooltip = document.getElementById('rd-sel-tooltip');
            if (!selTooltip) return;

            if (decoded && decoded.match(/(https?:\/\/[^\s]+|magnet:\?[^\s]+)/i)) {
                try {
                    const rect = sel.getRangeAt(0).getBoundingClientRect();
                    selTooltip.style.top = (rect.top + window.scrollY) + 'px';
                    selTooltip.style.left = (rect.left + window.scrollX + rect.width / 2) + 'px';
                    selTooltip.classList.add('show');
                    selTooltip.dataset.content = decoded;
                } catch(e) {}
            } else {
                selTooltip.classList.remove('show');
            }
            }, 150);
        };
        document.addEventListener('selectionchange', this._selectionChangeHandler);

        // Click handler for selection tooltip
        this._selectionClickHandler = (e) => {
            const selTooltip = document.getElementById('rd-sel-tooltip');
            if (selTooltip && e.target.closest('#rd-sel-tooltip')) {
                const content = selTooltip.dataset.content;
                if (content) {
                    UI.openTab('links', () => handleManualInput(content));
                    selTooltip.classList.remove('show');
                }
            }
        };
        document.addEventListener('click', this._selectionClickHandler);
    }
};
