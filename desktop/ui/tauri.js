if (window.__TAURI__) {
  const invoke = window.__TAURI__.core.invoke;
  window.router = Object.freeze({
    status: () => invoke('router_status'),
    usage: (start, end) => invoke('router_usage', { start, end }),
    refresh: () => invoke('router_refresh'),
    start: () => invoke('router_start'),
    stop: () => invoke('router_stop'),
    copy: (field) => invoke('router_copy', { field }),
    apiKeys: () => invoke('router_api_keys'),
    addApiKey: (name) => invoke('router_add_api_key', { name }),
    revokeApiKey: (id) => invoke('router_revoke_api_key', { id }),
    test: () => invoke('router_test'),
    chooseBinary: () => invoke('router_choose_binary'),
    save: (settings) => invoke('router_save', { settings }),
    setDefaults: (model, effort) => invoke('router_set_defaults', { model, effort }),
  });
}
