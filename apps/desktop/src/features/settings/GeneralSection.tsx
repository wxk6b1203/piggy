/**
 * 通用设置（docs/04 §2.2）：会话目录 + Piggy 自身的运行设置。
 *
 * 拆自原 SettingsTab 的「运行」与「pi 设置」两节——它们回答的都是同一个问题
 * "这套 Piggy 用哪个 pi、跑在哪儿、默认多大胆"，分成两页只是历史包袱。
 *
 * 「默认使用系统 pi」是明确的产品要求：安装包虽然捆绑自定义 pi，
 * 但不能劫持用户机器上已有的安装。所以来源默认 system，捆绑只作为显式选项
 * 与"系统没装 pi"时的兜底。这里同时把**实际生效的那个二进制**显示出来——
 * 设置值不等于结果（有回退、也可能被 PI_BIN 覆盖），必须让人看得见。
 */
import { useCallback, useEffect, useState } from 'react';
import { Button, Input, Select, Switch } from 'antd';
import { toast } from '@/lib/feedback';
import { cmd } from '@/lib/ipc';
import { savePerfConfig } from '@/lib/perfConfig';
import { loadTitleModels, type ModelOption } from '@/lib/sessionTitle';
import { thinkingOptions } from '@/lib/thinking';
import { useAppConfig, type RailPlacement, type TranscriptDetail } from '@/stores/appConfig';
import { BundledPluginsRow } from './BundledPluginsRow';

interface PiSourceOption {
  id: 'system' | 'bundled' | 'custom';
  label: string;
  available: boolean;
}
interface PiSourceState {
  source: PiSourceOption['id'];
  customPath: string | null;
  builtinAvailable: boolean;
  builtinPath: string | null;
  current: { path: string; version: string; source: string; via: string; fromEnv: boolean } | null;
  options: PiSourceOption[];
}
interface PermissionModeInfo {
  id: 'read-only' | 'workspace' | 'full';
  label: string;
  tools: string | null;
  pathGuard: boolean;
}

/** 标题字数硬上限，与 Rust `sessions::title::HARD_MAX_CHARS` 手工对齐（2026-10-31: 200 → 205）。 */
const TITLE_MAX_CHARS_LIMIT = 205;

export function GeneralSection() {
  const [pi, setPi] = useState<PiSourceState | null>(null);
  const [permModes, setPermModes] = useState<PermissionModeInfo[]>([]);
  const [perm, setPerm] = useState<string>('workspace');
  const [perf, setPerf] = useState({ max_workers: 8, idle_timeout_min: 10 });
  const [delegation, setDelegation] = useState(false);
  // source 是 Windows 事故后加的：默认地址出问题时，得能一眼看出这个目录是
  // 默认值、settings.json 里的自定义值、还是 PI_CODING_AGENT_SESSION_DIR 环境变量。
  const [sessionDir, setSessionDir] = useState<{
    dir: string;
    isCustom: boolean;
    raw: string | null;
    source?: 'default' | 'settings' | 'env';
  } | null>(null);
  const [dirInput, setDirInput] = useState('');
  // 标题生成（docs/03 §2.16）
  const [titleCfg, setTitleCfg] = useState<{ maxChars: number; source: string; model: string; thinking: string }>({
    maxChars: 25,
    source: 'both',
    model: '',
    thinking: '',
  });
  // 「标题模型」下拉的数据（`pi --list-models` 的结果，真机 0.6s）
  const [models, setModels] = useState<ModelOption[] | null>(null);
  const [modelsNote, setModelsNote] = useState<string | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  // 手动输入模式：列表拉不到时**必须**有这条路，否则用户遇到
  // "pi 没列出来的模型"就再也填不进去了（以前这里是自由输入框）。
  // null = 用户还没表态（由"列表有没有拉到"决定，见下面的 manualModel）
  const [manualModelOverride, setManualModelOverride] = useState<boolean | null>(null);
  // 会话预览滚动条（docs/04 §2.6）：三态开关，改完立刻推给所有已打开的会话
  const railPlacement = useAppConfig((s) => s.railPlacement);
  const setRailPlacement = useAppConfig((s) => s.setRailPlacement);
  const transcriptDetail = useAppConfig((s) => s.transcriptDetail);
  const setTranscriptDetail = useAppConfig((s) => s.setTranscriptDetail);
  /* 新会话首轮结束后自动生成标题（docs/03 §2.16）。默认开；开关状态在 appConfig store ——
     `lib/autoTitle` 在会话落定时读它，改完立刻对所有会话生效。 */
  const autoTitle = useAppConfig((s) => s.autoTitle);
  const setAutoTitle = useAppConfig((s) => s.setAutoTitle);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => {
    void cmd<PiSourceState>('pi_source_options').then(setPi).catch((e) => toast.error(String(e)));
    void cmd<{ modes: PermissionModeInfo[] }>('permission_modes')
      .then((r) => setPermModes(r.modes ?? []))
      .catch(() => {});
    void cmd<{
      max_workers: number;
      idle_timeout_min: number;
      permission_mode?: string;
      subagent_delegation?: boolean;
      title_max_chars?: number;
      title_source?: string;
      title_model?: string | null;
      title_thinking?: string | null;
      auto_title?: boolean;
    }>('perf_config_load')
      .then((c) => {
        setPerf({ max_workers: c.max_workers, idle_timeout_min: c.idle_timeout_min });
        setDelegation(c.subagent_delegation ?? false);
        if (c.permission_mode) setPerm(c.permission_mode);
        if (typeof c.auto_title === 'boolean') setAutoTitle(c.auto_title);
        setTitleCfg({
          maxChars: c.title_max_chars ?? 25,
          source: c.title_source ?? 'both',
          model: c.title_model ?? '',
          thinking: c.title_thinking ?? '',
        });
      })
      .catch(() => {});
    // 模型列表：拉不到不是致命错误——退回手动输入，并把原因说出来。
    // **不缓存**：用户可能刚在「模型」页加了个提供商，切回来就该看到它。
    setModelsLoading(true);
    void loadTitleModels()
      .then((r) => {
        setModels(r.models);
        setModelsNote(
          r.models.length === 0
            ? `pi 没有列出任何可用模型${r.note ? `——它说：${r.note}` : ''}。可以直接手动填 provider/modelId。`
            : null,
        );
      })
      .catch((e) => {
        setModels([]);
        setModelsNote(`拉取模型列表失败（${String(e)}）——可以手动填 provider/modelId。`);
      })
      .finally(() => setModelsLoading(false));
    void cmd<{ dir: string; isCustom: boolean; raw: string | null; source?: 'default' | 'settings' | 'env' }>(
      'session_dir_effective',
    )
      .then((v) => {
        setSessionDir(v);
        setDirInput(v.raw ?? '');
      })
      .catch(() => {});
  }, [setAutoTitle]);

  useEffect(reload, [reload]);

  const save = async (patch: {
    piSource?: string;
    piPath?: string;
    permissionMode?: string;
    perf?: typeof perf;
    delegation?: boolean;
    title?: { maxChars: number; source: string; model: string; thinking: string };
    /** 新会话首轮结束后自动生成标题 */
    autoTitle?: boolean;
    /** 预览滚动条位置（off / left / right） */
    rail?: RailPlacement;
    /** 工作步骤展示档位（compact / standard / detailed / verbose） */
    detail?: TranscriptDetail;
  }) => {
    if (busy) return;
    setBusy(true);
    try {
      /* 只说自己关心的字段：必填的 maxWorkers / idleTimeoutMin 由 `savePerfConfig`
         从磁盘现值带上（那条命令缺了它们会直接报 "missing required key"）。
         其余字段"不传 = 保持既有值" —— 后端本来就是读-改-写，前端不必把整份配置搬来搬去。 */
      await savePerfConfig({
        max_workers: patch.perf?.max_workers,
        idle_timeout_min: patch.perf?.idle_timeout_min,
        piSource: patch.piSource,
        piPath: patch.piPath,
        subagentDelegation: patch.delegation,
        titleMaxChars: patch.title?.maxChars,
        titleSource: patch.title?.source,
        titleModel: patch.title?.model,
        titleThinking: patch.title?.thinking,
        autoTitle: patch.autoTitle,
        /* ⚠️ 这两项**总是**取当前 store 值：改设置页里任何别的开关时会把它们一起写回，
           而闭包里的值可能是这次渲染之前的（设置页开着不动、别处改了档位 → 一保存就写回旧值）。 */
        transcriptRail: patch.rail ?? useAppConfig.getState().railPlacement,
        transcriptDetail: patch.detail ?? useAppConfig.getState().transcriptDetail,
      });
      // 改的是"新会话默认档位"，不是某个标签页的档位 —— 用专门的命令，不传 tabId
      if (patch.permissionMode) await cmd('pi_set_default_permission', { mode: patch.permissionMode });
      /* 自动标题是**立刻生效**的（订阅者读 store，不需要新建/重启会话），
         别套用下面那句"需重启"——那会让人以为开关没生效。 */
      const onlyAutoTitle = patch.autoTitle !== undefined && Object.keys(patch).length === 1;
      toast.success(
        onlyAutoTitle ? '已保存（自动生成标题对之后完成的回合生效）' : '已保存（对新建会话生效；已在跑的会话需重启）',
      );
      reload();
    } catch (e) {
      // 配置有问题就在这里报出来，而不是等用户开新会话才炸
      toast.error(String(e));
    } finally {
      setBusy(false);
    }
  };

  const pickPath = async () => {
    try {
      // 必须是「选文件」不是「选目录」：custom 要的是可执行文件本身，
      // 选到文件夹会被后端的 is_file() 拒绝。
      const p = await cmd<string | null>('pick_pi_binary', { start: pi?.customPath ?? null });
      // 用户取消 → 什么都不改（不切到 custom，也不留一个"custom 但没路径"的坏配置）
      if (!p) return;
      await save({ piSource: 'custom', piPath: p });
    } catch (e) {
      toast.error(String(e));
    }
  };

  /** 点来源按钮：custom 必须**先选到路径**再切档，否则会写下一个解析不了的配置。 */
  const pickSource = (id: PiSourceOption['id']) => {
    if (id === 'custom') void pickPath();
    else void save({ piSource: id });
  };

  const applySessionDir = async () => {
    try {
      const v = await cmd<Record<string, unknown>>('settings_read');
      const trimmed = dirInput.trim();
      if (trimmed) v.sessionDir = trimmed;
      else delete v.sessionDir;
      await cmd('settings_write', { value: v });
      toast.success('会话目录已更新（新会话生效）');
      reload();
    } catch (e) {
      toast.error(String(e));
    }
  };

  // 禁用的选项要给出**看得见**的理由，不能只靠 tooltip（鼠标悬停才知道 = 看起来像坏了）
  const disabledReason = pi?.builtinAvailable
    ? null
    : '「捆绑 pi」不可用：当前是 lite SKU，安装包里没有捆绑 pi。用 full SKU 构建后可选。';

  // 「标题模型」下拉：按 provider 分组（与聊天里的模型选择器同一套分组方式），
  // 外加一项"跟会话自己的模型"（值 = 空串，落库就是清掉覆盖）。
  const modelSelectOptions = [
    { value: '', label: '跟会话自己的模型' },
    ...Array.from(new Set((models ?? []).map((m) => m.provider))).map((provider) => ({
      label: provider,
      options: (models ?? [])
        .filter((m) => m.provider === provider)
        .map((m) => ({
          value: `${m.provider}/${m.id}`,
          label: m.reasoning ? m.id : `${m.id}（不支持思考）`,
        })),
    })),
  ];
  const modelsLoaded = models !== null && models.length > 0;
  // 用户没显式选过"手动输入"时：列表拉不到就自动退回输入框
  const manualModel =
    manualModelOverride === null ? models !== null && !modelsLoaded : manualModelOverride;
  // 选中的模型支持不支持思考：只有**明确知道**它不支持时才禁用那个下拉。
  // 留空（= 跟会话自己的模型）时不知道是谁，就不禁用——那时 pi 会按实际模型自己降级。
  const selectedModel = (models ?? []).find((m) => `${m.provider}/${m.id}` === titleCfg.model);
  const thinkingUnsupported = selectedModel ? !selectedModel.reasoning : false;

  return (
    <div className="pg-settings-editor">
      <h2 className="pg-settings-title">通用设置</h2>

      <div className="pg-settings-row">
        <span className="pg-settings-label">基础会话目录</span>
        <Input
          style={{ maxWidth: 420 }}
          placeholder="默认 ~/.pi/agent/sessions（支持绝对路径与 ~）"
          value={dirInput}
          onChange={(e) => setDirInput(e.target.value)}
          onPressEnter={() => void applySessionDir()}
        />
        <Button onClick={() => void applySessionDir()}>应用</Button>
        {sessionDir && (
          <span className="pg-fg-dim">
            当前生效：{sessionDir.dir}
            {sessionDir.source === 'env'
              ? '（自定义 · 来自环境变量 PI_CODING_AGENT_SESSION_DIR）'
              : sessionDir.isCustom
                ? '（自定义）'
                : '（默认）'}
          </span>
        )}
      </div>
      <p className="pg-fg-dim pg-settings-note">已有会话不会移动，新会话写入新目录</p>

      {/* 会话标题生成（docs/03 §2.16）：三个设置项各自对应一个真实的选择 */}
      <div className="pg-settings-row" data-title-settings>
        <span className="pg-settings-label">会话标题</span>
        <span className="pg-fg-dim">最多</span>
        <Input
          type="number"
          min={1}
          max={TITLE_MAX_CHARS_LIMIT}
          style={{ width: 84 }}
          value={titleCfg.maxChars}
          onChange={(e) =>
            setTitleCfg((c) => ({ ...c, maxChars: Number(e.target.value) || 1 }))
          }
          onBlur={() => void save({ title: titleCfg })}
          aria-label="标题字数上限"
        />
        <span className="pg-fg-dim">个字符</span>
        <Select
          style={{ width: 200 }}
          value={titleCfg.source}
          onChange={(v) => {
            const next = { ...titleCfg, source: v };
            setTitleCfg(next);
            void save({ title: next });
          }}
          aria-label="标题取材"
          options={[
            { value: 'both', label: '第一条 + 最近几条' },
            { value: 'first', label: '只看第一条消息' },
            { value: 'recent', label: '只看最近几条' },
          ]}
        />
      </div>
      <div className="pg-settings-row">
        <span className="pg-settings-label">标题模型</span>
        {manualModel ? (
          <Input
            className="pg-title-modelinput"
            placeholder="provider/modelId"
            value={titleCfg.model}
            onChange={(e) => setTitleCfg((c) => ({ ...c, model: e.target.value }))}
            onBlur={() => void save({ title: titleCfg })}
            aria-label="标题模型"
          />
        ) : (
          <Select
            className="pg-title-model"
            showSearch
            allowClear
            loading={modelsLoading}
            data-title-model-select
            value={titleCfg.model || undefined}
            placeholder="跟会话自己的模型"
            // 清空（点 ×）= 回到"跟会话自己的模型"，而不是留一个空字符串
            onChange={(v) => {
              const next = { ...titleCfg, model: v ?? '' };
              setTitleCfg(next);
              void save({ title: next });
            }}
            aria-label="标题模型"
            optionFilterProp="label"
            options={modelSelectOptions}
          />
        )}
        <Select
          className="pg-title-thinking"
          allowClear
          data-title-thinking-select
          value={titleCfg.thinking || undefined}
          placeholder="跟模型默认"
          disabled={thinkingUnsupported}
          onChange={(v) => {
            const next = { ...titleCfg, thinking: v ?? '' };
            setTitleCfg(next);
            void save({ title: next });
          }}
          aria-label="标题思考强度"
          options={thinkingOptions()}
        />
        {modelsLoaded && (
          <Button
            className="pg-title-manual"
            type="link"
            size="small"
            onClick={() => setManualModelOverride(!manualModel)}
          >
            {manualModel ? '从列表里选' : '手动输入'}
          </Button>
        )}
      </div>
      {titleCfg.model && (
        <p className="pg-fg-dim pg-settings-note">
          标题会用 <code>{titleCfg.model}</code> 生成；清空 = 用该会话最后一次用过的模型。
          思考强度留空 = 不传 <code>--thinking</code>，用 pi 与模型自己的默认档。
        </p>
      )}
      {/* 「列表为什么是空的 / 为什么没有下拉」必须说出来：pi 的原话通常就在 note 里
          （没配密钥、或它换了表格格式），比"没有可用模型"这种话有用得多。
          **不能只在有下拉时显示**——恰恰是自动退回手动输入的时候，
          用户最需要知道"列表去哪了"。 */}
      {modelsNote && (
        <p className="pg-runtime-note" data-title-models-note>
          {modelsNote}
        </p>
      )}
      {thinkingUnsupported && (
        <p className="pg-runtime-note" data-title-thinking-note>
          <code>{titleCfg.model}</code> 没有声明推理能力，pi 只认「关闭」——
          所以这里的档位不可选（会话里的选择器对它会显示同一件事）。
        </p>
      )}
      {/* 选了档位之后的**真话**：pi 会在请求时按模型能力收敛档位，界面看不到结果。
          实测（本地假模型 + 抓请求体）：没声明的模型里「极高/最大」都变成 high，
          而声明了 `low: null` 的模型请求 low 会被**升**成 medium。
          不说这一句，用户会以为选了就一定按选的走——那是本项目最忌讳的静默失效。 */}
      {titleCfg.thinking && !thinkingUnsupported && (
        <p className="pg-fg-dim pg-settings-note" data-title-thinking-clamp>
          档位由 pi 在发请求时按**模型自己声明的能力**收敛：模型没声明的档位会被换成它支持的
          那一档（实测：未声明的模型里「极高 / 最大」都会发成 <code>high</code>），
          而这一步的结果界面上看不到。
        </p>
      )}
      {/* 自动生成标题（2026-12-10 用户要求，默认开）：
          只有**新建的空白会话**在**第一轮结束后**自动起一次生成；历史会话打开时不动。
          关闭只是不再自动发生，显式入口（右键 / ✎ / 命令面板）照旧可用。 */}
      <div className="pg-settings-row" data-auto-title-setting>
        <span className="pg-settings-label">自动生成标题</span>
        <Switch
          checked={autoTitle}
          disabled={busy}
          onChange={(v) => {
            setAutoTitle(v);
            void save({ autoTitle: v });
          }}
        />
        <span className="pg-fg-dim">
          新建的空白会话在第一轮对话结束后自动生成标题（默认开）。
          关闭后仍可从会话右键菜单、✎ 图标或命令面板手动生成。
        </span>
      </div>
      <p className="pg-fg-dim pg-settings-note">
        生成时会新起一个一次性 pi 进程（<code>--no-session</code>），所以这段对话不会进会话转录。
        入口：会话行右键菜单、行上的 ✎ 图标、命令面板的「生成会话标题」。
      </p>

      <div className="pg-settings-row">
        <span className="pg-settings-label">pi 可执行文件</span>
        <div className="pg-runtime-modes">
          {(pi?.options ?? []).map((o) => (
            <button
              key={o.id}
              type="button"
              className={`pg-btn${pi?.source === o.id ? ' pg-btn-primary' : ''}`}
              disabled={!o.available || busy}
              title={o.available ? undefined : '当前是 lite SKU（未捆绑 pi）'}
              onClick={() => pickSource(o.id)}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>
      {disabledReason && <p className="pg-runtime-note">{disabledReason}</p>}

      {pi?.source === 'custom' && (
        <div className="pg-settings-row">
          <span className="pg-settings-label">自定义路径</span>
          <Input
            value={pi.customPath ?? ''}
            placeholder="/path/to/pi"
            onChange={(e) => setPi((s) => (s ? { ...s, customPath: e.target.value } : s))}
            // 清空输入框不该把空路径写回去（那会得到一个解析不了的 custom 配置）。
            // 后端也会拦，但这里直接不发请求，用户不会看到一个莫名其妙的报错。
            onBlur={() => {
              const v = (pi.customPath ?? '').trim();
              if (v) void save({ piSource: 'custom', piPath: v });
            }}
          />
          <Button onClick={() => void pickPath()}>选择文件…</Button>
        </div>
      )}

      <div className="pg-runtime-current">
        {pi?.current ? (
          <>
            <div>
              当前生效：<code>{pi.current.path}</code>
            </div>
            <div className="pg-fg-dim">
              版本 {pi.current.version} · 来源 {pi.current.source} · 经 {pi.current.via}
            </div>
            {pi.current.fromEnv && (
              <div className="pg-runtime-warn">
                被环境变量 <code>PI_BIN</code> 覆盖——界面上的选择当前不生效。
              </div>
            )}
          </>
        ) : (
          <div className="pg-runtime-warn">当前没有可用的 pi 二进制；新建会话会失败。</div>
        )}
      </div>

      <div className="pg-settings-row">
        <span className="pg-settings-label">新会话默认权限</span>
        <div className="pg-runtime-modes">
          {permModes.map((m) => (
            <button
              key={m.id}
              className={`pg-btn${perm === m.id ? ' pg-btn-primary' : ''}`}
              disabled={busy}
              title={m.tools ? `工具：${m.tools}` : '不限制工具'}
              onClick={() => void save({ permissionMode: m.id })}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      <div className="pg-settings-row">
        <span className="pg-settings-label">并发会话上限</span>
        <Input
          type="number"
          style={{ width: 90 }}
          value={perf.max_workers}
          onChange={(e) => setPerf((p) => ({ ...p, max_workers: Number(e.target.value) || 1 }))}
          onBlur={() => void save({ perf })}
        />
        <span className="pg-settings-label">空闲回收（分钟，0 = 不回收）</span>
        <Input
          type="number"
          style={{ width: 90 }}
          value={perf.idle_timeout_min}
          onChange={(e) => setPerf((p) => ({ ...p, idle_timeout_min: Number(e.target.value) || 0 }))}
          onBlur={() => void save({ perf })}
        />
      </div>

      {/* 会话预览滚动条（docs/04 §2.6）：左/右/关三态。
          打开时会在**两侧同时**留白，这样正文列仍然居中（用户的要求）。 */}
      <div className="pg-settings-row">
        <span className="pg-settings-label">会话预览滚动条</span>
        <div className="pg-runtime-modes" data-rail-setting>
          {(
            [
              ['off', '关闭'],
              ['left', '左侧'],
              ['right', '右侧'],
            ] as [RailPlacement, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`pg-btn${railPlacement === id ? ' pg-btn-primary' : ''}`}
              disabled={busy}
              data-rail-option={id}
              onClick={() => {
                setRailPlacement(id);
                void save({ rail: id });
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="pg-fg-dim">
          主会话区一侧的刻度梯：一条刻度 = 一轮对话，亮的那条是当前读到的位置。
          悬停看这一轮的问与答，点击跳过去。
        </span>
      </div>

      {/* 工作步骤展示（docs/04 §2.1.6）：四档，控制"过程"显示到哪一层。
          DSH 把这一项放在 `Settings → General → Work details`，四档的名字照抄。 */}
      <div className="pg-settings-row">
        <span className="pg-settings-label">工作步骤展示</span>
        <div className="pg-runtime-modes" data-detail-setting>
          {(
            [
              ['compact', '简洁'],
              ['standard', '标准'],
              ['detailed', '详细'],
              ['verbose', '完全展开'],
            ] as [TranscriptDetail, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`pg-btn${transcriptDetail === id ? ' pg-btn-primary' : ''}`}
              disabled={busy}
              data-detail-option={id}
              onClick={() => {
                setTranscriptDetail(id);
                void save({ detail: id });
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="pg-fg-dim">
          一轮结束后，把这一轮的思考与工具调用折成一行「已完成工作 · 用时」：
          简洁只留标题、标准带耗时、详细直接摊开过程、完全展开连标题行都不画。
          正在跑的那一轮与中止/失败的回合**永远摊开**。
        </span>
      </div>

      {/* 随包带的 pi 插件（docs/06 §7）：可见性 + 开关。
          `-e` 注入的扩展在"插件"页里看不见（那页扫的是 pi 自己的发现目录），
          所以在这里单列一块，免得用户找不到"我那个提问插件到底在不在"。 */}
      <BundledPluginsRow onChanged={reload} />

      <div className="pg-settings-row">
        <span className="pg-settings-label">子代理委派</span>
        <Switch
          checked={delegation}
          disabled={busy}
          onChange={(v) => {
            setDelegation(v);
            void save({ delegation: v });
          }}
        />
        <span className="pg-fg-dim">
          开启后 pi 会主动把可独立完成的工作交给子代理（侦察 / 独立复核 / 并行调研）。
        </span>
      </div>
      {/* 限制档位也允许委派（2026-10-30）：子代理的工具白名单由 bridge 收窄到
          父会话同一套，并强制子会话加载守卫扩展。这里必须说清"继承"而不是"放开"，
          否则用户会以为只读档能派生出可写子代理。 */}
      {delegation ? (
        <p className="pg-fg-dim pg-settings-note">
          已开启：新会话会往系统提示词追加一段委派策略，并自动激活 <code>subagent</code> 工具
          （否则模型得先自己调一次 <code>subagents_enable</code>——实测那正是"pi 几乎不用子代理"的直接原因）。
          子代理<strong>继承当前权限档位</strong>：仅可查看 / 工作区内修改下拿不到 shell，
          工具白名单与父会话一致，子会话也会加载同一份守卫。策略只授权可独立完成、可验证的工作；
          需要来回澄清的、一两处小改动仍要求它自己做。
        </p>
      ) : null}

      <p className="pg-fg-dim pg-settings-note">
        切换 pi 二进制或权限档位只影响<strong>新建 / 重启</strong>的会话；已在运行的会话继续用启动时的设置。
      </p>
    </div>
  );
}
