// State Module
    // =========================================================================

    const State = {
        apiKey: '',
        settings: {},
        currentTab: Config.TAB_KEYS.LINKS,
        isExpanded: false,
        isMobile: false,
        // Data
        linkHistory: [],
        cachedTorrents: [],
        cachedCloud: [],
        scannedLinksMap: new Map(),
        dynamicHosts: [],
        hostsUpdatedAt: null,
        hostsFetchFailed: false,
        liveHosts: {},
        userProfile: null,
        trafficData: null,
        // Transient
        processedUrls: new Set(),
        completedTorrentsMemory: new Set(),
        isFirstTorrentFetch: true,
        torrentRefreshInterval: null,
        magnetCacheQueue: [],
        cacheCheckTimer: null,
        // Queue
        queueProcessing: false,
        queueCancel: false,
        queueCompleted: 0,
        queueTotal: 0,
        // Session
        sessionStats: { processed: 0 },
        linksHistoryFilter: '',
        linksHistoryTypeFilter: 'all',
        lastUrl: location.href,
        unrestrictCache: new Map(),
        linkCheckCache: new Map(),
        pageCollapsedDomains: new Set(),
        torrentStatusFilter: 'all',
        pageLinkCache: new Map(),
        cloudPage: 1,
        cloudHasMore: false,
        activeTorrentCount: null,
        apiHostRegex: null,
        apiHostRegexFolder: null,
        trafficDetails: null,
        updateInfo: {
            checking: false,
            latest: null,
            checkedAt: null,
            updateAvailable: false,
            error: null
        }
    };

    // =========================================================================
    // State Initialization
    // =========================================================================

    State.apiKey = Config.getKey();
    State.isMobile = Config.isMobile;

    // A malformed value in userscript storage must not prevent the whole
    // dashboard from loading. This can happen after a manual backup restore or
    // an interrupted userscript-manager write.
    let savedSettings = {};
    try {
        const storedSettings = JSON.parse(GM_getValue('rd_settings', '{}'));
        savedSettings = storedSettings && typeof storedSettings === 'object' && !Array.isArray(storedSettings)
            ? storedSettings
            : {};
    } catch (_) {
        // Keep the corrupt value untouched; migrateSettings supplies defaults
        // and the next normal settings save will replace it safely.
    }
    State.settings = migrateSettings(savedSettings);

    if (State.settings.rememberLastTab) {
        const lastTab = GM_getValue('rd_last_tab', Config.TAB_KEYS.LINKS);
        if (Object.values(Config.TAB_KEYS).includes(lastTab)) {
            State.currentTab = lastTab;
        }
    }

    // Load and validate history (cap at 500)
    try {
        const hist = JSON.parse(GM_getValue('rd_link_history', '[]'));
        State.linkHistory = Array.isArray(hist) ? hist.filter(h => h && h.type).slice(-500) : [];
    } catch(e) { State.linkHistory = []; }

    // Load dynamic hosts
    try {
        const savedHosts = JSON.parse(GM_getValue('rd_dynamic_hosts', '[]'));
        State.dynamicHosts = Array.isArray(savedHosts) ? savedHosts.filter(h => typeof h === 'string') : [];
    } catch(e) { State.dynamicHosts = []; }
    const savedHostsAt = parseInt(GM_getValue('rd_hosts_updated_at', '0'), 10);
    if (savedHostsAt > 0) State.hostsUpdatedAt = savedHostsAt;

    // Cached update check (startup toast + Settings badge)
    const cachedLatest = GM_getValue('rd_latest_version', '');
    if (cachedLatest) {
        State.updateInfo.latest = cachedLatest;
        State.updateInfo.updateAvailable = compareVersions(cachedLatest, Config.VERSION) > 0;
    }
    const lastUpdateCheck = parseInt(GM_getValue('rd_last_update_check', '0'), 10);
    if (lastUpdateCheck > 0) State.updateInfo.checkedAt = lastUpdateCheck;

    // Now build the host regex
    Config.hostRegex = Config.getActiveRegex();

    // =========================================================================
