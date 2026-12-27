/**
 * timeline.js —— Web 端回复时间线推导（DeepSeek chat-demo services/chat/view.ts 对等）。
 *
 * 纯计算：把 thinking / 搜索 / 打开网页 / 页内查找 / 阅读链接 / 正文片段
 * 归并成可在界面上渲染的 steps 与来源列表；不触碰 DOM，供 app.js 与单测共用。
 *
 * 稳定接口（globalThis.OmniTimeline）：
 *   buildReplyView(blocks, streaming) -> { steps, answer, sources, searchResults }
 *   getTotalThinkingSeconds(steps, now) -> number | null
 *   areaTitle(view, streaming, now, hasResponse) -> { key, params }
 *   getSiteName(url) / mergeStatus(statuses)
 */
(function (root) {
  'use strict';

  var isWebUrl = function (url) { return /^https?:\/\//i.test(String(url || '')); };

  var getSiteName = function (url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
  };

  var isDeepSearchKind = function (kind) { return kind === 'deep_search' || kind === 'deep_image_search'; };
  var isImageSearchKind = function (kind) { return kind === 'image_search' || kind === 'deep_image_search'; };

  var normalizeStatus = function (status, streaming) {
    if (status === 'wip' || status === 'done' || status === 'failed') return status;
    return streaming ? 'wip' : 'failed';
  };

  var mergeStatus = function (statuses) {
    if (statuses.indexOf('wip') >= 0) return 'wip';
    var allFailed = statuses.length > 0 && statuses.every(function (s) { return s === 'failed'; });
    return allFailed ? 'failed' : 'done';
  };

  /** 来源登记：同一 URL 只编号一次，编号按首次出现顺序（对齐 DeepSeek SourceRegistry） */
  function createSourceRegistry() {
    var list = [];
    var byUrl = new Map();
    function add(url, title, publishedAt, metadata) {
      if (!isWebUrl(url)) return null;
      var meta = metadata || {};
      var siteName = String(meta.siteName || meta.site_name || '').trim() || getSiteName(url);
      var snippet = String(meta.snippet || '').trim() || null;
      var siteIcon = String(meta.siteIcon || meta.site_icon || '').trim() || null;
      var existing = byUrl.get(url);
      if (existing) {
        if (existing.title === url && title) existing.title = String(title);
        if (existing.siteName === getSiteName(url) && siteName) existing.siteName = siteName;
        if (!existing.publishedAt) existing.publishedAt = publishedAt || null;
        if (!existing.snippet) existing.snippet = snippet;
        if (!existing.siteIcon) existing.siteIcon = siteIcon;
        return existing;
      }
      var source = {
        url: url,
        title: title ? String(title) : url,
        siteName: siteName,
        publishedAt: publishedAt || null,
        snippet: snippet,
        siteIcon: siteIcon,
        index: list.length + 1,
      };
      list.push(source);
      byUrl.set(url, source);
      return source;
    }
    return { list: list, add: add };
  }

  var joinTextBlocks = function (blocks, registry) {
    var markdown = '';
    var text = '';
    blocks.forEach(function (block) {
      var raw = typeof block.text === 'string' ? block.text : '';
      text += raw;
      var indexes = [];
      (block.citations || []).forEach(function (citation) {
        var source = registry.add(citation.url, citation.title, null);
        if (source && indexes.indexOf(source.index) < 0) indexes.push(source.index);
      });
      var body = indexes.length > 0 ? raw.replace(/\s+$/, '') : raw;
      markdown += body;
      indexes.forEach(function (index) { markdown += '[citation:' + index + ']'; });
      markdown += raw.slice(body.length);
    });
    return { markdown: markdown, text: text };
  };

  /**
   * blocks：
   *   { type: 'thinking', text, elapsedSeconds?, startedAt?, endedAt? }
   *   { type: 'text', text, citations?, isTemplate? }
   *   { type: 'search', id, kind?, action: 'search', queries: [...], results: [...], status? }
   *   { type: 'open', id, action: 'open_page', url, title, status? }
   *   { type: 'find', id, action: 'find', pattern, status? }
   *   { type: 'read_link', id, action: 'read_link', url, title, status? }
   * 也兼容 DeepSeek 风格的 server_tool_use + result（resultType/result）字段。
   */
  function buildReplyView(blocks, streaming) {
    var list = Array.isArray(blocks) ? blocks : [];
    var registry = createSourceRegistry();
    var searchResults = [];
    var steps = [];
    var mergedSearch = new Map();
    var mergedThinking = null;
    var pendingText = [];

    var addSearchResults = function (results) {
      (results || []).forEach(function (item) {
        if (!item) return;
        var source = registry.add(item.url, item.title, item.publishedAt || item.page_age || null, item);
        if (source && searchResults.indexOf(source) < 0) searchResults.push(source);
      });
    };

    // 来源编号按搜索结果、打开的网页在回复中出现的顺序（先于步骤归并）
    list.forEach(function (block) {
      if (!block) return;
      if (block.type === 'search') addSearchResults(block.results);
      if (block.type === 'open' && block.results) addSearchResults(block.results);
    });

    var flushPreamble = function () {
      if (!pendingText.length) return;
      var joined = joinTextBlocks(pendingText, registry);
      if (joined.markdown.trim()) {
        steps.push({ type: 'text', key: 'text-' + pendingText[0].index, markdown: joined.markdown });
      }
      pendingText = [];
    };

    list.forEach(function (block, index) {
      if (!block) return;
      if (block.type === 'text' && block.isTemplate) return;
      if (block.type !== 'thinking') mergedThinking = null;
      if (block.type === 'text') {
        pendingText.push({ index: index, text: block.text, citations: block.citations });
        return;
      }
      if (block.type === 'thinking') {
        var thinkingText = typeof block.text === 'string' ? block.text : (block.thinking || '');
        if (mergedThinking) {
          mergedThinking.blocks.push({
            thinking: thinkingText,
            elapsedSeconds: block.elapsedSeconds,
            startedAt: block.startedAt,
            endedAt: block.endedAt,
          });
        } else if (thinkingText) {
          flushPreamble();
          mergedThinking = {
            type: 'thinking',
            key: block.key || ('thinking-' + index),
            blocks: [{
              thinking: thinkingText,
              elapsedSeconds: block.elapsedSeconds,
              startedAt: block.startedAt,
              endedAt: block.endedAt,
            }],
          };
          steps.push(mergedThinking);
        }
        return;
      }

      var action = block.action || (block.type === 'search' ? 'search' : block.type);
      if (action === 'search') {
        flushPreamble();
        var kind = block.kind || 'search';
        var status = normalizeStatus(block.status, streaming);
        var queries = Array.isArray(block.queries) ? block.queries.slice() : (block.query ? [block.query] : []);
        var found = [];
        (block.results || []).forEach(function (item) {
          var source = registry.add(item.url, item.title, item.publishedAt || item.page_age || null, item);
          if (source && found.indexOf(source) < 0) found.push(source);
        });
        var last = steps.length ? steps[steps.length - 1] : null;
        var target = isDeepSearchKind(kind)
          ? (last && last.type === 'search' && last.kind === kind ? last : null)
          : mergedSearch.get(kind);
        if (target) {
          target.queries = target.queries.concat(queries);
          found.forEach(function (source) {
            if (target.results.indexOf(source) < 0) target.results.push(source);
          });
          target.status = mergeStatus([target.status, status]);
        } else {
          var step = {
            type: 'search',
            key: block.id || block.key || ('search-' + index),
            kind: kind,
            queries: queries,
            results: found,
            status: status,
          };
          steps.push(step);
          if (!isDeepSearchKind(kind)) mergedSearch.set(kind, step);
        }
        return;
      }

      if (action === 'open_page' || block.type === 'open') {
        flushPreamble();
        var pageStatus = normalizeStatus(block.status, streaming);
        var page = {
          id: block.id || ('open-' + index),
          url: isWebUrl(block.url) ? block.url : undefined,
          title: block.title || block.url || '',
          status: pageStatus,
        };
        var lastStep = steps.length ? steps[steps.length - 1] : null;
        if (lastStep && lastStep.type === 'open') lastStep.pages.push(page);
        else steps.push({ type: 'open', pages: [page] });
        return;
      }

      if (action === 'find') {
        flushPreamble();
        var item = {
          id: block.id || ('find-' + index),
          pattern: block.pattern || '',
          status: normalizeStatus(block.status, streaming),
        };
        var lastFind = steps.length ? steps[steps.length - 1] : null;
        if (lastFind && lastFind.type === 'find') lastFind.patterns.push(item);
        else steps.push({ type: 'find', patterns: [item] });
        return;
      }

      if (action === 'read_link') {
        flushPreamble();
        var linkStatus = normalizeStatus(block.status, streaming);
        // 阅读链接仅展示进行态；成功、失败或中止后隐藏（对齐 DeepSeek view.ts）
        if (linkStatus !== 'wip') return;
        var link = {
          id: block.id || ('link-' + index),
          url: isWebUrl(block.url) ? block.url : undefined,
          title: block.title || block.url || '',
          status: linkStatus,
        };
        var lastLink = steps.length ? steps[steps.length - 1] : null;
        if (lastLink && lastLink.type === 'read_link') lastLink.links.push(link);
        else steps.push({ type: 'read_link', links: [link] });
      }
    });

    var answer = pendingText.length > 0 ? joinTextBlocks(pendingText, registry) : null;
    return {
      steps: steps,
      answer: answer && answer.text ? answer : null,
      sources: registry.list,
      searchResults: searchResults,
    };
  }

  /** 思考总用时（秒）：各思考块用时之和，至少 1 秒；有块缺少用时时返回 null */
  function getTotalThinkingSeconds(steps, now) {
    var total = 0;
    (steps || []).forEach(function (step) {
      if (step.type !== 'thinking' || total === null) return;
      var blocks = Array.isArray(step.blocks) ? step.blocks : [step];
      blocks.forEach(function (block) {
        if (total === null) return;
        if (typeof block.elapsedSeconds === 'number') {
          total += block.elapsedSeconds * 1000;
          return;
        }
        if (typeof block.startedAt === 'number') {
          total += (typeof block.endedAt === 'number' ? block.endedAt : now) - block.startedAt;
          return;
        }
        total = null;
      });
    });
    if (total === null) return null;
    return Math.max(1, Math.round(total / 1000));
  }

  /** 折叠区标题（对齐 DeepSeek getAreaTitle；返回 i18n key + 参数） */
  function areaTitle(view, streaming, now, hasResponse) {
    var steps = (view && view.steps) || [];
    var answered = hasResponse !== undefined
      ? hasResponse
      : !!(view && view.answer !== null && view.answer !== undefined);
    if (answered) {
      var count = getTotalThinkingSeconds(steps, now || Date.now());
      if (count === null) return { key: 'timeline.thinkingSwitch', params: {} };
      return count === 1
        ? { key: 'timeline.doneOne', params: {} }
        : { key: 'timeline.done', params: { n: count } };
    }
    if (!streaming) return { key: 'timeline.stopped', params: {} };
    var last = steps.length ? steps[steps.length - 1] : null;
    if (last && last.type === 'search' && last.status === 'wip') {
      return { key: isImageSearchKind(last.kind) ? 'timeline.imageSearching' : 'timeline.deepSearching', params: {} };
    }
    if (
      last && (
        (last.type === 'open' && last.pages.some(function (p) { return p.status === 'wip'; })) ||
        (last.type === 'find' && last.patterns.some(function (p) { return p.status === 'wip'; }))
      )
    ) {
      return { key: 'timeline.browsing', params: {} };
    }
    if (last && last.type === 'read_link' && last.links.some(function (l) { return l.status === 'wip'; })) {
      return { key: 'timeline.readingLink', params: {} };
    }
    return { key: 'timeline.thinking', params: {} };
  }

  /** 服务端工具结果块 → 来源列表（DeepSeek web_search_result / web_fetch_result 语义） */
  function serverResultSources(block) {
    if (!block) return [];
    if (block.type === 'web_search_tool_result') {
      var sources = [];
      (Array.isArray(block.content) ? block.content : []).forEach(function (it) {
        if (!it || it.type !== 'web_search_result' || !isWebUrl(it.url)) return;
        if (sources.length >= 8) return;
        sources.push({
          title: (typeof it.title === 'string' && it.title.trim()) ? it.title.trim() : getSiteName(it.url),
          url: it.url,
          ...(typeof it.snippet === 'string' && it.snippet.trim() ? { snippet: it.snippet.trim().slice(0, 240) } : {}),
        });
      });
      return sources;
    }
    if (block.type === 'web_fetch_tool_result') {
      var c = block.content || {};
      if (c.type !== 'web_fetch_result' || !isWebUrl(c.url)) return [];
      var title = (c.content && typeof c.content.title === 'string' && c.content.title.trim()) ? c.content.title.trim() : getSiteName(c.url);
      var data = (c.content && c.content.source && typeof c.content.source.data === 'string') ? c.content.source.data : '';
      var firstLine = data.split('\n').map(function (l) { return l.trim(); }).filter(Boolean)[0] || '';
      return [{ title: title, url: c.url, ...(firstLine ? { snippet: firstLine.slice(0, 180) } : {}) }];
    }
    return [];
  }

  /** 服务端工具结果块 → 文本输出（历史回放兜底 / 复制导出；错误前缀保持与 Omni tool 结果一致） */
  function formatServerResultOutput(block) {
    if (!block) return '错误：结果未返回';
    if (block.type === 'web_search_tool_result') {
      var items = Array.isArray(block.content) ? block.content : [];
      var err = items.filter(function (it) { return it && it.type === 'web_search_tool_result_error'; })[0];
      if (err) return '错误：搜索暂不可用（' + (err.error_code || 'unavailable') + '）';
      var lines = [];
      serverResultSources(block).forEach(function (s, i) {
        lines.push((i + 1) + '. ' + s.title);
        lines.push(s.url);
        if (s.snippet) lines.push(s.snippet);
      });
      return lines.join('\n');
    }
    if (block.type === 'web_fetch_tool_result') {
      var c = block.content || {};
      if (c.type === 'web_fetch_result') {
        var title = (c.content && c.content.title) || '';
        var data = (c.content && c.content.source && c.content.source.data) || '';
        return '### ' + (c.url || '') + '\n\n' + [title, data].filter(Boolean).join('\n');
      }
      var map = { url_not_accessible: '抓取失败（url_not_accessible）', url_not_allowed: '被拦截（url_not_allowed）', unavailable: '服务异常或未完成（unavailable）' };
      return '错误：' + (map[c.error_code] || ('抓取失败（' + (c.error_code || 'unavailable') + '）'));
    }
    return '';
  }

  /**
   * DeepSeek SourceRegistry prepass（服务端块来源编号，与 view.ts buildReplyView 对齐）：
   * 按 server_tool_use 与结果块配对；搜索结果全部登记；web_fetch_result 仅在配对 use.kind=deep_search 时登记。
   * 返回按 index 排列的来源列表（供 Web 历史/实时引用角标与来源面板统一使用）。
   */
  function collectServerCitationSources(blocks, citations) {
    var list = Array.isArray(blocks) ? blocks : [];
    var results = new Map();
    list.forEach(function (b) {
      if (b && (b.type === 'web_search_tool_result' || b.type === 'web_fetch_tool_result')) results.set(b.tool_use_id, b);
    });
    var registry = createSourceRegistry();
    list.forEach(function (b) {
      if (!b || b.type !== 'server_tool_use') return;
      var res = results.get(b.id);
      if (!res) return;
      if (res.type === 'web_search_tool_result') {
        (Array.isArray(res.content) ? res.content : []).forEach(function (item) {
          if (item && item.type === 'web_search_result') registry.add(item.url, item.title, item.page_age || null, item);
        });
      } else if (res.type === 'web_fetch_tool_result' && b.kind === 'deep_search') {
        var c = res.content || {};
        if (c.type === 'web_fetch_result') {
          registry.add(c.url, c.content && c.content.title, c.published_at || null);
        }
      }
    });
    // 引用来源（Anthropic citations 持久化）：与 node 侧 markerForCitations 同序追加（已有 URL 去重）
    if (Array.isArray(citations)) {
      citations.forEach(function (c) {
        if (c && typeof c.url === 'string') registry.add(c.url, c.title || null, null);
      });
    }
    return registry.list;
  }

  /**
   * DeepSeek server_tool_use + result 块 → 历史渲染条目（与 loop 实时桥接的工具名/参数同口径）：
   * search/deep_search/image_search/deep_image_search / web_open / web_find / web_read_link。
   */
  function serverToolsToHistory(blocks) {
    var list = Array.isArray(blocks) ? blocks : [];
    var results = new Map();
    list.forEach(function (b) {
      if (b && (b.type === 'web_search_tool_result' || b.type === 'web_fetch_tool_result')) results.set(b.tool_use_id, b);
    });
    var out = [];
    list.forEach(function (b, i) {
      if (!b || b.type !== 'server_tool_use') return;
      var input = b.input && typeof b.input === 'object' ? b.input : {};
      var kind = typeof b.kind === 'string' && b.kind ? b.kind : 'search';
      var action = input.action || (kind === 'read_link' ? 'read_link' : 'search');
      var res = results.get(b.id);
      var id = b.id || ('srv-' + i);
      var ok = true;
      var error = '';
      if (res && res.type === 'web_search_tool_result') {
        var errItem = (Array.isArray(res.content) ? res.content : []).filter(function (it) { return it && it.type === 'web_search_tool_result_error'; })[0];
        if (errItem) { ok = false; error = '错误：搜索暂不可用（' + (errItem.error_code || 'unavailable') + '）'; }
      } else if (res && res.type === 'web_fetch_tool_result') {
        var c = res.content || {};
        if (c.type !== 'web_fetch_result') {
          ok = false;
          var map = { url_not_accessible: '抓取失败（url_not_accessible）', url_not_allowed: '被拦截（url_not_allowed）', unavailable: '服务异常或未完成（unavailable）' };
          error = '错误：' + (map[c.error_code] || '抓取失败（unavailable）');
        }
      } else if (res === undefined) {
        ok = false;
        error = '错误：结果未返回';
      }
      var sources = res ? serverResultSources(res) : [];
      var output = formatServerResultOutput(res);
      if (action === 'search') {
        var queries = Array.isArray(input.queries) ? input.queries.filter(function (q) { return typeof q === 'string' && q.trim(); }) : (input.query ? [input.query] : []);
        var name = kind === 'deep_image_search' ? 'deep_image_search' : kind === 'image_search' ? 'image_search' : kind === 'deep_search' ? 'deep_search' : 'web_search';
        out.push({
          id: id, name: name, argsJson: JSON.stringify({
            action: 'search', query: queries[0] || '', queries: queries, kind: kind,
            ...((kind === 'deep_search' || kind === 'deep_image_search') ? { deep: true } : {}),
          }),
          output: output, ok: ok, error: error, sources: sources,
        });
      } else if (action === 'open_page') {
        out.push({ id: id, name: 'web_open', argsJson: JSON.stringify({ action: 'open_page', url: input.url || '' }), output: output, ok: ok, error: error, sources: sources });
      } else if (action === 'find_in_page') {
        out.push({ id: id, name: 'web_find', argsJson: JSON.stringify({ action: 'find_in_page', url: input.url || '', pattern: input.pattern || '' }), output: output, ok: ok, error: error, sources: sources });
      } else {
        out.push({ id: id, name: 'web_read_link', argsJson: JSON.stringify({ action: 'read_link', url: input.url || '' }), output: output, ok: ok, error: error, sources: sources });
      }
    });
    return out;
  }

  root.OmniTimeline = {
    serverResultSources: serverResultSources,
    formatServerResultOutput: formatServerResultOutput,
    collectServerCitationSources: collectServerCitationSources,
    serverToolsToHistory: serverToolsToHistory,
    isDeepSearchKind: isDeepSearchKind,
    isImageSearchKind: isImageSearchKind,
    mergeStatus: mergeStatus,
    createSourceRegistry: createSourceRegistry,
    buildReplyView: buildReplyView,
    getTotalThinkingSeconds: getTotalThinkingSeconds,
    areaTitle: areaTitle,
    getSiteName: getSiteName,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
