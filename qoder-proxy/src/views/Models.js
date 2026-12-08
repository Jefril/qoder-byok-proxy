/**
 * Qoder BYOK 控制台 - 模型能力（只读参考）
 *
 * 定位：只看「某套配置里有哪些模型、各支持什么」，不负责切换。
 * 模型统一在 Qoder（IDE / Desktop）里直接选用。
 */

import { state, actions, subscribe } from '../store.js';
import { Badge, Card, esc, Icon, Table } from '../components.js';
import { bindAll, unbindAll } from '../view-bind.js';
import toast from '../toast.js';

const fmt = (n) => (n ? Number(n).toLocaleString() : '—');

export default {
  unsubscribeFunctions: [],
  keyword: '',
  capability: '',
  profile: '',

  async render(container) {
    container.innerHTML = `
      <div class="page-header">
        <h1 class="page-header__title">模型能力</h1>
        <p class="page-header__desc">对比各配置里有哪些模型、各支持什么能力</p>
      </div>

      <div id="m-head" class="mb-5"></div>
      <div id="m-table"></div>
    `;

    // 默认查看第一套配置
    this.profile = this.profile || (state.profiles || [])[0]?.name || '';
    this.renderHead();
    this.renderTable();
    this.setupSubscriptions();
    if (this.profile) this.refreshModels();
  },

  /** 后台拉模型列表，回来靠订阅重渲染表格 */
  refreshModels() {
    return actions.loadModels(this.profile).catch(() => { /* 表格里显示错误 */ });
  },

  setupSubscriptions() {
    this.unsubscribeFunctions.forEach((fn) => fn());
    this.unsubscribeFunctions = [];
    this.unsubscribeFunctions.push(
      subscribe('models', () => this.renderTable()),
      subscribe('status', () => {
        this.renderHead();
        this.renderTable();
      }),
      subscribe('profiles', () => {
        // 首次渲染时配置列表还没到，到了之后默认选第一套并拉模型
        const first = (state.profiles || [])[0]?.name || '';
        if (!this.profile && first) {
          this.profile = first;
          this.refreshModels();
        }
        this.renderHead();
      })
    );
  },

  models() { return state.models || []; },
  profiles() { return state.profiles || []; },

  /* ---------- 一张卡：数据来源 ---------- */
  renderHead() {
    const el = document.getElementById('m-head');
    if (!el) return;

    if (!state.status) {
      el.innerHTML = Card({ icon: Icon.cpu, iconVariant: 'accent', title: '模型数据来源', children: '<div class="skeleton skeleton--text" style="width:45%"></div>' });
      return;
    }

    const list = this.profiles();
    const sel = this.profile || list[0]?.name || '';
    const viewing = list.find((p) => p.name === sel);

    el.innerHTML = Card({
      icon: Icon.cpu,
      iconVariant: 'accent',
      title: '模型数据来源',
      subtitle: `上下文 ${fmt(viewing?.contextLength)} · 输出 ${fmt(viewing?.maxTokens)} · 思考 ${viewing?.reasoningEffort || '关闭'}`,
      bodyClass: 'card__body--tight',
      children: `
        <div class="flex items-end gap-3 flex-wrap">
          <div style="flex:1;min-width:220px">
            <label class="field__label" for="m-profile">查看哪个配置的模型</label>
            <select class="field__select" id="m-profile">
              ${list.length
                ? list.map((p) => `<option value="${esc(p.name)}" ${p.name === sel ? 'selected' : ''}>${esc(p.name)}</option>`).join('')
                : '<option value="">— 还没有配置 —</option>'}
            </select>
          </div>
          <div class="flex items-center gap-2" style="padding-bottom:9px">
            <span class="chip">${esc(viewing?.baseUrl || '未设置地址')}</span>
          </div>
        </div>
      `,
    });
  },

  /* ---------- 表格（搜索/筛选收到卡片头） ---------- */
  renderTable() {
    const el = document.getElementById('m-table');
    if (!el) return;

    if (!state.status) {
      el.innerHTML = Card({ icon: Icon.box, iconVariant: 'violet', title: '模型列表', children: '<div class="skeleton skeleton--text" style="width:100%"></div>' });
      return;
    }

    const all = this.models();
    const list = this.filtered();
    const viewing = this.profile || (state.profiles || [])[0]?.name || '';

    const toolbar = `
      <div class="flex items-center gap-2">
        <input class="field__input" id="m-q" placeholder="搜索模型" value="${esc(this.keyword)}"
               style="width:170px;min-height:32px;height:32px;font-size:12px">
        <select class="field__select" id="m-cap" style="width:118px;min-height:32px;height:32px;font-size:12px">
          <option value="">全部能力</option>
          <option value="vision" ${this.capability === 'vision' ? 'selected' : ''}>图片输入</option>
          <option value="reasoning" ${this.capability === 'reasoning' ? 'selected' : ''}>推理</option>
          <option value="tools" ${this.capability === 'tools' ? 'selected' : ''}>工具调用</option>
          <option value="thinking" ${this.capability === 'thinking' ? 'selected' : ''}>有思考档位</option>
        </select>
        <button class="btn btn--ghost btn--sm btn--icon" data-m="refresh" title="刷新">${Icon.refresh}</button>
      </div>
    `;

    if (!all.length) {
      el.innerHTML = Card({
        icon: Icon.box,
        iconVariant: 'violet',
        title: '模型列表',
        headerExtra: toolbar,
        children: `<p class="text-muted text-sm">「${esc(viewing || '当前上游')}」没返回模型${state.modelsError ? `：${esc(state.modelsError)}` : ''}。检查该上游的 Base URL 与 API Key。</p>`,
      });
      return;
    }

    el.innerHTML = Card({
      icon: Icon.box,
      iconVariant: 'violet',
      title: '模型列表',
      subtitle: `来自「${esc(viewing || '未选择')}」· ${list.length} / ${all.length} 个`,
      headerExtra: toolbar,
      bodyClass: 'card__body--flush',
      children: Table({
        className: 'table--compact',
        columns: [
          { label: '模型', key: 'name' },
          { label: '上下文', key: 'ctx', width: '104px' },
          { label: '输出上限', key: 'out', width: '104px' },
          { label: '能力', key: 'caps' },
          { label: '思考档位', key: 'levels', width: '200px' },
        ],
        rows: list.map((m) => {
          const caps = [
            m.vision ? Badge({ text: '图片', variant: 'info', dot: false }) : '',
            m.reasoning ? Badge({ text: '推理', variant: 'warning', dot: false }) : '',
            m.tools ? Badge({ text: '工具', variant: 'success', dot: false }) : '',
          ].filter(Boolean).join(' ');

          return {
            name: `
              <div style="min-width:0">
                <div style="font-weight:var(--weight-semibold);display:flex;align-items:center;gap:8px">
                  <span class="text-truncate" title="${esc(m.name || m.id)}">${esc(m.name || m.id)}</span>
                </div>
                <div class="text-xs text-muted text-mono text-truncate" title="${esc(m.id)}" style="margin-top:2px">${esc(m.id)}</div>
              </div>
            `,
            ctx: `<span class="text-mono text-sm">${fmt(m.context)}</span>`,
            out: `<span class="text-mono text-sm">${fmt(m.output)}</span>`,
            caps: `<div class="flex gap-1 flex-wrap">${caps || '<span class="text-muted text-xs">—</span>'}</div>`,
            levels: `<div class="flex gap-1 flex-wrap">${(m.levels || []).length
              ? m.levels.map((lv) => `<span class="chip">${esc(lv)}</span>`).join(' ')
              : '<span class="text-muted text-xs">不支持</span>'}</div>`,
            _cls: '',
          };
        }),
      }),
    });
  },

  filtered() {
    const kw = this.keyword.trim().toLowerCase();
    const cap = this.capability;
    return this.models().filter((m) => {
      if (cap === 'vision' && !m.vision) return false;
      if (cap === 'reasoning' && !m.reasoning) return false;
      if (cap === 'tools' && !m.tools) return false;
      if (cap === 'thinking' && !(m.levels || []).length) return false;
      if (!kw) return true;
      return `${m.id || ''} ${m.name || ''} ${(m.levels || []).join(' ')}`.toLowerCase().includes(kw);
    });
  },

  bindEvents() {
    bindAll(this);
    this.on(document, 'change', async (e) => {
      if (e.target.id === 'm-cap') {
        this.capability = e.target.value;
        this.renderTable();
        return;
      }
      if (e.target.id === 'm-profile') {
        this.profile = e.target.value;
        try {
          await actions.loadModels(this.profile);
        } catch (err) {
          toast.error(err.message || '拉取模型失败');
        }
        this.renderHead();
        this.renderTable();
      }
    });

    let timer = null;
    this.on(document, 'input', (e) => {
      if (e.target.id !== 'm-q') return;
      clearTimeout(timer);
      const v = e.target.value;
      timer = setTimeout(() => {
        this.keyword = v;
        this.renderTable();
        // 表格重渲染会替换输入框，需要把焦点和光标还原
        const q = document.getElementById('m-q');
        if (q) { q.focus(); q.setSelectionRange(v.length, v.length); }
      }, 250);
    });

    this.on(document, 'click', async (e) => {
      const btn = e.target.closest('[data-m]');
      if (!btn) return;
      if (!document.getElementById('m-table')) return;

      if (btn.dataset.m === 'refresh') {
        btn.disabled = true;
        try {
          await actions.loadModels(this.profile || (state.profiles || [])[0]?.name || '');
          this.renderHead();
          this.renderTable();
          toast.success(`已加载 ${this.models().length} 个模型`);
        } catch (err) {
          toast.error(err.message || '刷新失败');
        } finally {
          btn.disabled = false;
        }
      }
    });
  },

  destroy() {
    unbindAll(this);
    this.unsubscribeFunctions.forEach((fn) => fn());
    this.unsubscribeFunctions = [];
  },
};
