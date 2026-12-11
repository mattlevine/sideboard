/**
 * Pure renderers for the Sideboard MCP App cards, as browser JS source.
 *
 * The cards run inside another app's iframe (Claude desktop, Codex desktop),
 * so this is plain ES2020 shipped as a string, not a bundle. Tests evaluate
 * the same string in `vm`, so what is tested is what ships.
 *
 * Every function returns an HTML string built from escaped text. Nothing here
 * touches the DOM or the host bridge. Model-written HTML/SVG never goes through
 * these functions: the artifact card puts it in a nested sandboxed frame.
 *
 * Source rules: String.raw keeps regex backslashes; no backticks or dollar-brace
 * in the source (use \x60 for a backtick); never write a closing script tag.
 */
export const CARD_RENDER_JS = String.raw`
var SB = (function () {
  'use strict';

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isHttpUrl(u) {
    return /^https?:\/\/[^\s"'<>]+$/i.test(String(u || ''));
  }

  /**
   * The Sideboard mark (desktop BrandMark): a tilted outline cube over the
   * blue offset plate. Inline SVG, so the card's CSP needs no image domain.
   */
  var MARK = '<svg class="brand" viewBox="0 0 18 18" width="16" height="16" role="img" aria-label="Sideboard">' +
    '<title>Sideboard</title>' +
    '<rect x="4.25" y="4.25" width="11" height="11" rx="2.5" fill="#004070" transform="rotate(14 9.75 9.75)"/>' +
    '<rect x="2.25" y="2.25" width="11" height="11" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.5" transform="rotate(14 7.75 7.75)"/>' +
    '</svg>';

  function brand() {
    return MARK;
  }

  /** sideboard://chat/<id> for a chat id, or '' when the id is not a plain id. */
  function chatLink(id) {
    var s = String(id == null ? '' : id);
    return /^[A-Za-z0-9_-]{1,128}$/.test(s) ? 'sideboard://chat/' + s : '';
  }

  /** The only non-http link a card opens: a Sideboard chat, by id. */
  function isChatLink(u) {
    return /^sideboard:\/\/chat\/[A-Za-z0-9_-]{1,128}$/.test(String(u || ''));
  }

  /**
   * The https page (site/open/) that opens the same chat, for hosts that only
   * open https links. The id goes after the #, which browsers never send.
   */
  function chatWebLink(u) {
    return isChatLink(u) ? 'https://www.sideboard.build/open/#chat/' + String(u).slice('sideboard://chat/'.length) : '';
  }

  function openButton(id) {
    var url = chatLink(id);
    return url
      ? '<button type="button" class="ghost" data-act="open" data-chat-link="' + esc(url) + '" title="Open this chat in Sideboard">Open</button>'
      : '';
  }

  function linkHtml(label, url) {
    if (!isHttpUrl(url)) return label;
    var u = esc(url);
    return '<a href="' + u + '" data-href="' + u + '" rel="noreferrer">' + label + '</a>';
  }

  /** Inline markdown on raw text: code spans, links, bold, italic. Escapes first. */
  function inline(raw) {
    var codes = [];
    var text = String(raw).replace(/\x60([^\x60]+)\x60/g, function (_, c) {
      codes.push('<code>' + esc(c) + '</code>');
      return '\u0000' + (codes.length - 1) + '\u0000';
    });
    var links = [];
    text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (_, label, url) {
      links.push(linkHtml(esc(label), url));
      return '\u0001' + (links.length - 1) + '\u0001';
    });
    var out = esc(text)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
    out = out.replace(/\u0001(\d+)\u0001/g, function (_, i) {
      return links[Number(i)] || '';
    });
    return out.replace(/\u0000(\d+)\u0000/g, function (_, i) {
      return codes[Number(i)] || '';
    });
  }

  function splitRow(line) {
    var s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    return s.split('|').map(function (c) { return c.trim(); });
  }

  /** Block markdown: fences, headings, rules, quotes, lists, tables, paragraphs. */
  function md(src) {
    var lines = String(src == null ? '' : src).replace(/\r\n?/g, '\n').split('\n');
    var out = [];
    var para = [];
    var i = 0;
    function flush() {
      if (para.length) out.push('<p>' + inline(para.join(' ')) + '</p>');
      para = [];
    }
    while (i < lines.length) {
      var line = lines[i];
      var fence = /^\s*(\x60{3,}|~{3,})/.exec(line);
      if (fence) {
        flush();
        var close = fence[1];
        var buf = [];
        i++;
        while (i < lines.length && lines[i].trim().indexOf(close) !== 0) {
          buf.push(lines[i]);
          i++;
        }
        i++;
        out.push('<pre><code>' + esc(buf.join('\n')) + '</code></pre>');
        continue;
      }
      if (!line.trim()) { flush(); i++; continue; }
      var h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) {
        flush();
        var level = h[1].length;
        out.push('<h' + level + '>' + inline(h[2].replace(/\s+#+\s*$/, '')) + '</h' + level + '>');
        i++;
        continue;
      }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); out.push('<hr>'); i++; continue; }
      if (/^\s*>/.test(line)) {
        flush();
        var q = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          q.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        out.push('<blockquote>' + md(q.join('\n')) + '</blockquote>');
        continue;
      }
      var list = /^\s*([-*+]|\d+[.)])\s+/.exec(line);
      if (list) {
        flush();
        var ordered = /\d/.test(list[1]);
        var items = [];
        while (i < lines.length) {
          var m = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
          if (m) { items.push(m[2]); i++; continue; }
          if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) {
            items[items.length - 1] += ' ' + lines[i].trim();
            i++;
            continue;
          }
          break;
        }
        var tag = ordered ? 'ol' : 'ul';
        out.push('<' + tag + '>' + items.map(function (it) {
          var task = /^\[( |x|X)\]\s+(.*)$/.exec(it);
          if (task) {
            return '<li class="task">' + (task[1] === ' ' ? '☐ ' : '☑ ') + inline(task[2]) + '</li>';
          }
          return '<li>' + inline(it) + '</li>';
        }).join('') + '</' + tag + '>');
        continue;
      }
      if (/\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
        flush();
        var head = splitRow(line);
        i += 2;
        var rows = [];
        while (i < lines.length && /\|/.test(lines[i]) && lines[i].trim()) {
          rows.push(splitRow(lines[i]));
          i++;
        }
        out.push('<div class="table"><table><thead><tr>' + head.map(function (c) {
          return '<th>' + inline(c) + '</th>';
        }).join('') + '</tr></thead><tbody>' + rows.map(function (r) {
          return '<tr>' + r.map(function (c) { return '<td>' + inline(c) + '</td>'; }).join('') + '</tr>';
        }).join('') + '</tbody></table></div>');
        continue;
      }
      para.push(line.trim());
      i++;
    }
    flush();
    return out.join('\n');
  }

  var TYPE_LABEL = { html: 'HTML', svg: 'SVG', markdown: 'Markdown', react: 'React', log: 'Log' };

  /** Artifact card body. html/svg get a frame placeholder the bridge fills with srcdoc. */
  function artifact(args, canExpand) {
    var a = args || {};
    var type = String(a.type || 'markdown');
    var title = a.title ? esc(a.title) : 'Untitled';
    var head = '<header class="bar">' + MARK + '<span class="title">' + title + '</span>';
    if (type === 'log' && a.status) {
      head += '<span class="dot ' + esc(a.status) + '" title="' + esc(a.status) + '"></span>';
    }
    head += '<span class="muted">' + esc(type === 'log' && a.phase ? a.phase : (TYPE_LABEL[type] || type)) + '</span>';
    if (canExpand && (type === 'html' || type === 'svg' || type === 'markdown')) {
      head += '<button type="button" class="ghost" data-act="expand">Expand</button>';
    }
    head += '</header>';
    var content = a.content == null ? '' : String(a.content);
    if (type === 'html' || type === 'svg') {
      return head + '<iframe class="artifact-frame" data-artifact-frame sandbox="allow-scripts" title="' + title + '"></iframe>';
    }
    if (type === 'log') {
      return head + '<pre class="log">' + (content ? esc(content) : '<span class="muted">No new lines.</span>') + '</pre>';
    }
    if (type === 'react') {
      return head + '<p class="note">React artifacts run in Sideboard’s side column. The source is below.</p>' +
        '<details><summary>Source</summary><pre><code>' + esc(content) + '</code></pre></details>';
    }
    return head + '<div class="md">' + md(content) + '</div>';
  }

  /** Document for the nested artifact frame: the model's markup plus a height reporter. */
  function artifactDoc(type, content) {
    // Content height, not scrollHeight: scrollHeight never drops below the frame's own height.
    var report = '<script>(function(){function r(){try{var b=document.body;if(!b)return;' +
      'var h=b.getBoundingClientRect().bottom+(parseFloat(getComputedStyle(b).marginBottom)||0)+window.scrollY;' +
      'parent.postMessage({sbArtifactHeight:Math.ceil(h)},"*")}catch(e){}}' +
      'addEventListener("load",r);if(window.ResizeObserver){new ResizeObserver(r).observe(document.documentElement)}setTimeout(r,60)})()<' + '/script>';
    var body = String(content == null ? '' : content);
    if (type === 'svg') {
      return '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}svg{max-width:100%;height:auto;display:block}</style></head><body>' + body + report + '</body></html>';
    }
    return body + report;
  }

  var COLUMNS = [
    ['running', 'Running'],
    ['queued', 'Queued'],
    ['new', 'New'],
    ['draft', 'Draft'],
    ['review', 'Review'],
    ['approved', 'Approved'],
    ['done', 'Merged']
  ];

  function baseName(p) {
    var parts = String(p || '').split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }

  function prLabel(url) {
    var m = /\/pull\/(\d+)/.exec(String(url || ''));
    return m ? '#' + m[1] : 'PR';
  }

  function cardTitle(c) {
    if (c.kind === 'pr') return c.title || ('#' + c.number);
    if (c.kind === 'ticket') return (c.identifier ? c.identifier + ' ' : '') + (c.title || '');
    return c.title || c.ref || c.id || '';
  }

  function boardRow(c, opts) {
    var blocked = !!(c && c.blockedReason);
    var cls = 'row' + (blocked ? ' blocked' : '');
    var mark = '';
    if (c.status === 'running') mark = '<span class="dot running" title="Running"></span>';
    else if (c.status === 'queued') mark = '<span class="dot queued" title="Queued"></span>';
    else if (c.status === 'error') mark = '<span class="dot failed" title="Error"></span>';
    var meta = [];
    var repo = baseName(c.repoPath);
    if (repo) meta.push(esc(repo));
    if (opts && opts.stage) meta.push(esc(opts.stage));
    if (c.agent) meta.push(esc(c.agent));
    if (c.chatCount && c.chatCount > 1) meta.push(esc(c.chatCount) + ' chats');
    var tags = (c.tags || []).map(function (t) { return '<span class="tag">#' + esc(t) + '</span>'; }).join(' ');
    var pr = c.prUrl || (c.kind === 'pr' ? c.url : '');
    var prHtml = pr && isHttpUrl(pr)
      ? '<a class="pill" href="' + esc(pr) + '" data-href="' + esc(pr) + '">' + esc(prLabel(pr)) + '</a>'
      : '';
    var reason = blocked ? '<div class="reason">' + esc(c.blockedReason) + '</div>' : '';
    var open = c.kind === 'thread' ? openButton(c.id) : '';
    var acts = open ? '<span class="acts">' + open + '</span>' : '';
    return '<li class="' + cls + '">' +
      '<div class="row-main"><span class="mark">' + mark + '</span><span class="row-title">' + esc(cardTitle(c)) + '</span>' + prHtml + acts + '</div>' +
      '<div class="row-meta">' + meta.join(' · ') + (tags ? ' ' + tags : '') + '</div>' +
      reason + '</li>';
  }

  /** Home board card from list_board JSON ({ columns, hidden, totals }). */
  function board(data) {
    var d = data || {};
    var cols = d.columns || {};
    var hidden = d.hidden || {};
    var needs = [];
    var running = 0;
    var total = 0;
    COLUMNS.forEach(function (col) {
      (cols[col[0]] || []).forEach(function (c) {
        total++;
        if (c.status === 'running') running++;
        if (c.blockedReason) needs.push([c, col[1]]);
      });
    });
    var summary = [];
    if (needs.length) summary.push(needs.length + ' need' + (needs.length === 1 ? 's' : '') + ' you');
    if (running) summary.push(running + ' running');
    summary.push(total + ' workspace' + (total === 1 ? '' : 's'));
    var html = '<header class="bar">' + MARK + '<span class="title">Sideboard</span><span class="muted">' + esc(summary.join(' · ')) + '</span></header>';
    if (!total) return html + '<p class="note">No open workspaces.</p>';
    if (needs.length) {
      html += '<section class="needs"><h3>Needs you</h3><ul>' + needs.map(function (n) {
        return boardRow(n[0], { stage: n[1] });
      }).join('') + '</ul></section>';
    }
    COLUMNS.forEach(function (col) {
      var list = (cols[col[0]] || []).filter(function (c) { return !c.blockedReason; });
      var more = Number(hidden[col[0]] || 0);
      if (!list.length && !more) return;
      html += '<section><h3>' + esc(col[1]) + '</h3><ul>' + list.map(function (c) {
        return boardRow(c);
      }).join('') + '</ul>' + (more ? '<p class="more">+' + esc(more) + ' more</p>' : '') + '</section>';
    });
    return html;
  }

  function urgencyMark(u, status) {
    if (u === 'running' || status === 'running') return '<span class="dot running" title="Running"></span>';
    if (status === 'queued') return '<span class="dot queued" title="Queued"></span>';
    if (status === 'error' || status === 'broken') return '<span class="dot failed" title="Error"></span>';
    return '';
  }

  function askButton(title, id) {
    var text = 'Tell me where the Sideboard chat “' + String(title || 'Untitled') + '” stands (chat id ' + String(id) + ').';
    return '<button type="button" class="ghost ask" data-act="ask" data-ask="' + esc(text) + '" title="Ask about it in this chat">Ask</button>';
  }

  /** Row actions: Open in Sideboard, then Ask in this chat. */
  function rowActs(title, id) {
    return '<span class="acts">' + openButton(id) + askButton(title, id) + '</span>';
  }

  function fleetRow(w, extra) {
    var blocked = !!w.blockedReason;
    var meta = [];
    if (extra) meta.push(esc(extra));
    if (w.repo) meta.push(esc(w.repo));
    if (w.chats > 1) meta.push(esc(w.chats) + ' chats');
    return '<li class="row' + (blocked ? ' blocked' : '') + '">' +
      '<div class="row-main"><span class="mark">' + urgencyMark(w.urgency, w.status) + '</span><span class="row-title">' + esc(w.title) + '</span>' + rowActs(w.title, w.id) + '</div>' +
      (meta.length ? '<div class="row-meta">' + meta.join(' · ') + '</div>' : '') +
      (blocked ? '<div class="reason">' + esc(w.blockedReason) + '</div>' : '') + '</li>';
  }

  /** Fleet card from list_org JSON ({ fleet, unowned? }): what needs you, then each orchestrator and its workspaces. */
  function fleet(data) {
    var d = data || {};
    var orgs = d.fleet || [];
    var unowned = d.unowned || [];
    var needs = [];
    var running = 0;
    var workspaces = unowned.length;
    orgs.forEach(function (o) {
      if (o.urgency === 'blocked') needs.push({ title: o.name, id: o.id, urgency: o.urgency, status: o.status, blockedReason: o.blockedReason || 'Waiting on you', extra: 'Orchestrator' });
      if (o.urgency === 'running') running++;
      (o.workspaces || []).forEach(function (w) {
        workspaces++;
        if (w.urgency === 'running') running++;
        if (w.urgency === 'blocked') needs.push({ title: w.title, id: w.id, urgency: w.urgency, status: w.status, blockedReason: w.blockedReason || 'Waiting on you', chats: w.chats, extra: o.name });
      });
    });
    unowned.forEach(function (w) {
      if (w.urgency === 'running') running++;
      if (w.urgency === 'blocked') needs.push({ title: w.title, id: w.id, urgency: w.urgency, status: w.status, blockedReason: w.blockedReason || 'Waiting on you', chats: w.chats, repo: w.repo });
    });
    var summary = [];
    if (needs.length) summary.push(needs.length + ' need' + (needs.length === 1 ? 's' : '') + ' you');
    if (running) summary.push(running + ' running');
    summary.push(orgs.length + ' orchestrator' + (orgs.length === 1 ? '' : 's'));
    summary.push(workspaces + ' workspace' + (workspaces === 1 ? '' : 's'));
    var html = '<header class="bar">' + MARK + '<span class="title">Sideboard fleet</span><span class="muted">' + esc(summary.join(' · ')) + '</span></header>';
    if (!orgs.length && !unowned.length) return html + '<p class="note">No orchestrators or open workspaces.</p>';
    if (needs.length) {
      html += '<section class="needs"><h3>Needs you</h3><ul>' + needs.map(function (n) { return fleetRow(n, n.extra); }).join('') + '</ul></section>';
    }
    orgs.forEach(function (o) {
      var depth = Math.max(0, Math.min(4, Number(o.depth || 0)));
      var bits = [];
      if (o.runFrom) bits.push('run from ' + o.runFrom);
      if (o.you) bits.push('this chat');
      if (o.held) bits.push(o.held + ' held for it');
      if (o.pendingNotes) bits.push(o.pendingNotes + ' note' + (o.pendingNotes === 1 ? '' : 's') + ' waiting');
      var own = (o.workspaces || []).filter(function (w) { return w.urgency !== 'blocked'; });
      html += '<section class="org" style="margin-left:' + (depth * 14) + 'px">' +
        '<div class="org-head"><span class="mark">' + (o.urgency === 'blocked' ? '' : urgencyMark(o.urgency, o.status)) + '</span>' +
        '<span class="org-name">' + (depth ? '↳ ' : '') + esc(o.name) + '</span>' +
        (bits.length ? '<span class="org-tag">' + esc(bits.join(' · ')) + '</span>' : '') +
        rowActs(o.name, o.id) + '</div>' +
        (o.goal ? '<div class="org-goal">' + esc(o.goal) + '</div>' : '') +
        (own.length ? '<ul>' + own.map(function (w) { return fleetRow(w); }).join('') + '</ul>' : '') + '</section>';
    });
    var calm = unowned.filter(function (w) { return w.urgency !== 'blocked'; });
    if (calm.length) {
      html += '<section><h3>Not under an orchestrator</h3><ul>' + calm.map(function (w) { return fleetRow(w); }).join('') + '</ul></section>';
    }
    return html;
  }

  /** ask_user card: options per question, one Send button. */
  function question(args) {
    var qs = (args && args.questions) || [];
    var html = '<header class="bar">' + MARK + '<span class="title">' + (qs.length === 1 ? 'Question' : esc(qs.length) + ' questions') + '</span><span class="muted">Sideboard</span></header>';
    qs.forEach(function (q, qi) {
      var type = q.multiSelect ? 'checkbox' : 'radio';
      html += '<fieldset class="q" data-q="' + qi + '"><legend>';
      if (q.header) html += '<span class="chip">' + esc(q.header) + '</span>';
      html += '<span class="q-text">' + esc(q.question) + '</span></legend>';
      (q.options || []).forEach(function (o, oi) {
        html += '<label class="opt"><input type="' + type + '" name="q' + qi + '" data-q="' + qi + '" value="' + esc(o.label) + '" data-opt="' + oi + '">' +
          '<span><span class="opt-label">' + esc(o.label) + '</span>' +
          (o.description ? '<span class="opt-desc">' + esc(o.description) + '</span>' : '') + '</span></label>';
      });
      html += '<label class="opt other"><input type="' + type + '" name="q' + qi + '" data-q="' + qi + '" data-other="1" value="">' +
        '<span><span class="opt-label">Other</span><input type="text" class="other-text" data-other-text="' + qi + '" placeholder="Type an answer"></span></label>';
      html += '</fieldset>';
    });
    html += '<div class="actions"><span class="status" data-status></span><button type="button" class="primary" data-act="send" disabled>Send answer</button></div>';
    return html;
  }

  /**
   * The chat message a Send click posts. picks[qi] is a list of chosen labels
   * (the Other text included). Returns '' until every question has an answer.
   */
  function answerText(args, picks) {
    var qs = (args && args.questions) || [];
    if (!qs.length) return '';
    var lines = [];
    for (var i = 0; i < qs.length; i++) {
      var chosen = (picks[i] || []).filter(function (s) { return String(s).trim(); });
      if (!chosen.length) return '';
      var label = qs[i].header || qs[i].question;
      lines.push(qs.length === 1 ? chosen.join(', ') : label + ': ' + chosen.join(', '));
    }
    return lines.join('\n');
  }

  function errorNote(text) {
    return '<p class="note error">' + esc(text) + '</p>';
  }

  return {
    esc: esc,
    isHttpUrl: isHttpUrl,
    brand: brand,
    chatLink: chatLink,
    isChatLink: isChatLink,
    chatWebLink: chatWebLink,
    inline: inline,
    md: md,
    artifact: artifact,
    artifactDoc: artifactDoc,
    board: board,
    fleet: fleet,
    question: question,
    answerText: answerText,
    errorNote: errorNote
  };
})();
`;
