// The model pill's menu. With the Orchestrator it picks who writes the answer and who it speaks as;
// with a single agent it picks the CLI that does the work.
import { useState, type ReactElement, type ReactNode } from 'react';
import { Asterisk, Bot, Cpu, FileText, Gauge, KeyRound, Terminal } from 'lucide-react';
import type { ChatOptions, HerdrCliProfile } from '../../../../../shared/commandCenter';
import {
  chatCliPrefix,
  cliStateLabel,
  cliUnavailableReason,
  decodeChatModel,
  encodeChatModel,
  groupCliChoices,
} from '../../composerCliChoices';
import { ComposerMenu, MenuItem } from './ComposerMenu';

type ChatModel = ChatOptions['models'][number];
type ChatCli = ChatOptions['clis'][number];

const WINDOW_NAMES: Record<string, string> = { five_hour: '5-hour limit', seven_day: 'Weekly limit' };
/** Lists longer than this get a filter. */
const FILTER_FROM = 8;

export const effortLabel = (effort: string): string =>
  effort === 'xhigh' ? 'Extra high' : effort ? effort[0]!.toUpperCase() + effort.slice(1) : '';

/** The model that will answer: the one picked, else the configured one. */
export function activeModel(options: ChatOptions | null, selected: string): ChatModel | undefined {
  const wanted = selected && selected !== 'auto' ? selected : options?.default_model;
  return options?.models.find((model) => model.id === wanted);
}

const modelIcon = (model: ChatModel): ReactElement =>
  model.source === 'claude' ? <Asterisk size={15} className="kp-cm-claude" /> : <Cpu size={14} />;

function FilteredList<T>({ items, name, render }: { items: T[]; name: (item: T) => string; render: (item: T) => ReactNode }): ReactElement {
  const [filter, setFilter] = useState('');
  const needle = filter.trim().toLowerCase();
  return (
    <>
      {items.length > FILTER_FROM && (
        <input
          type="search"
          className="kp-cm-filter"
          aria-label="Filter"
          placeholder="Filter"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          autoFocus
        />
      )}
      <div className="kp-cm-scroll">{items.filter((item) => name(item).toLowerCase().includes(needle)).map(render)}</div>
    </>
  );
}

interface OrchestratorProps {
  anchor: HTMLElement;
  onClose: () => void;
  options: ChatOptions | null;
  modelId: string;
  onModel: (id: string) => void;
  onCli: (id: string) => void;
  effort: string;
  onEffort: (effort: string) => void;
  agentId: string;
  onAgent: (id: string) => void;
  onOpenModelSettings?: () => void;
}

/** Claude Code lists its families in lower case (`sonnet`); in a menu they read as names. */
export function cliModelLabel(cli: { id: string }, name: string): string {
  if (!name) return 'Its own default';
  return cli.id === 'claude-code' ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}

export function ModelMenu(props: OrchestratorProps): ReactElement {
  const { options, modelId, onModel, onCli, effort, onEffort, agentId, onAgent, onClose, onOpenModelSettings } = props;
  const [sub, setSub] = useState<string | null>(null);
  const models = options?.models ?? [];
  const clis = options?.clis ?? [];
  const current = activeModel(options, modelId);
  const decoded = decodeChatModel(modelId);
  const currentCli = decoded ? clis.find((cli) => cli.id === decoded.cliId) : undefined;
  const efforts = currentCli?.efforts ?? (current?.source === 'claude' ? (options?.efforts ?? []) : []);
  const endpointModels = models.filter((m) => m.source === 'endpoint');
  const chatClis = clis.filter((cli) => chatCliPrefix(cli.id));
  const agent = options?.agents.find((a) => a.id === agentId);

  const choose = (model: ChatModel): void => {
    onModel(model.id === options?.default_model ? 'auto' : model.id);
    onCli(decodeChatModel(model.id)?.cliId ?? '');
    onClose();
  };
  const chooseEncoded = (id: string): void => {
    onModel(id);
    onCli(decodeChatModel(id)?.cliId ?? '');
    onClose();
  };
  const cliModelRow = (cli: ChatCli, name: string): ReactElement => {
    const id = encodeChatModel(cli.id, name);
    return (
      <MenuItem
        key={id}
        icon={<Cpu size={14} />}
        label={cliModelLabel(cli, name)}
        hint={id === modelId ? effortLabel(effort) : undefined}
        checked={id === modelId}
        onClick={() => chooseEncoded(id)}
      />
    );
  };
  const modelRow = (model: ChatModel): ReactElement => (
    <MenuItem
      key={model.id}
      icon={modelIcon(model)}
      label={model.label}
      hint={model.id === current?.id && model.source === 'claude' ? effortLabel(effort) : undefined}
      checked={model.id === current?.id}
      disabled={!model.available}
      title={model.available ? model.id : 'Claude Code is not installed on this machine'}
      onClick={() => choose(model)}
    />
  );

  const flyoutCli = sub?.startsWith('cli:') ? clis.find((cli) => `cli:${cli.id}` === sub) : undefined;
  const flyout = flyoutCli
    ? {
        title: flyoutCli.label,
        content: (
          <div className="kp-cm-scroll">
            {flyoutCli.id === 'claude-code'
              ? flyoutCli.models.map((name) => cliModelRow(flyoutCli, name))
              : (
                <>
                  {cliModelRow(flyoutCli, '')}
                  {flyoutCli.models.map((name) => cliModelRow(flyoutCli, name))}
                </>
              )}
          </div>
        ),
      }
    : sub === 'endpoint'
      ? { title: 'Endpoint models', content: <FilteredList items={endpointModels} name={(m: ChatModel) => m.id} render={modelRow} /> }
      : sub === 'usage'
        ? {
            title: 'Claude usage',
            content: options?.usage.length ? (
              <div className="kp-cm-scroll">
                {options.usage.map((window) => (
                  <div key={window.window} className="kp-cm-usage">
                    <span>{WINDOW_NAMES[window.window] ?? window.window.replaceAll('_', ' ')}</span>
                    <b className="cc-num">{Math.round(window.used * 100)}%</b>
                    <progress value={window.used} max={1} />
                    <small>Resets {new Date(window.resets_at * 1000).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</small>
                  </div>
                ))}
              </div>
            ) : (
              <p className="kp-cm-empty">The figures arrive with the first answer from a Claude model.</p>
            ),
          }
        : sub === 'agents'
          ? {
              title: 'Agents',
              content: (
                <FilteredList
                  items={[{ id: '', name: 'Main Agent' }, ...[...(options?.agents ?? [])].sort((a, b) => a.name.localeCompare(b.name))]}
                  name={(item) => item.name}
                  render={(item) => (
                    <MenuItem
                      key={item.id || 'main'}
                      icon={<FileText size={14} />}
                      label={item.name}
                      checked={item.id === (agent?.id ?? '')}
                      onClick={() => {
                        onAgent(item.id);
                        onClose();
                      }}
                    />
                  )}
                />
              ),
            }
          : null;

  return (
    <ComposerMenu anchor={props.anchor} label="Model" onClose={onClose} flyout={flyout} onCloseFlyout={() => setSub(null)}>
      <div className="kp-cm-head">Model</div>
      {!options && <p className="kp-cm-empty">Reading the models…</p>}
      {options && chatClis.every((cli) => !cli.available) && endpointModels.length === 0 && (
        <p className="kp-cm-empty">No chat CLI is installed on this machine.</p>
      )}
      {chatClis
        .filter((cli) => cli.available)
        .map((cli) => (
          <MenuItem
            key={cli.id}
            icon={<Terminal size={14} />}
            label={cli.label}
            hint={currentCli?.id === cli.id ? decoded?.model || 'Default' : undefined}
            checked={currentCli?.id === cli.id}
            submenu
            open={sub === `cli:${cli.id}`}
            onClick={() => setSub(sub === `cli:${cli.id}` ? null : `cli:${cli.id}`)}
          />
        ))}
      {endpointModels.length > 0 && (
        <MenuItem icon={<Cpu size={14} />} label="Endpoint model" submenu open={sub === 'endpoint'} onClick={() => setSub(sub === 'endpoint' ? null : 'endpoint')} />
      )}
      {chatClis
        .filter((cli) => !cli.available)
        .map((cli) => (
          <MenuItem
            key={cli.id}
            icon={<Terminal size={14} />}
            label={cli.label}
            disabled
            detail="Not installed"
            title={`${cli.label} is not installed on this machine`}
            onClick={() => undefined}
          />
        ))}
      {clis
        .filter((cli) => !chatCliPrefix(cli.id) && cli.available)
        .map((cli) => (
          <MenuItem
            key={cli.id}
            icon={<Terminal size={14} />}
            label={cli.label}
            disabled
            detail="Single agent only"
            title="This CLI cannot answer Orchestrator turns. Switch to Single agent to use it."
            onClick={() => undefined}
          />
        ))}
      {efforts.length > 0 && options && (
        <div className="kp-cm-effort" role="group" aria-label="Thinking effort">
          {efforts.map((level) => (
            <button key={level} type="button" aria-pressed={level === effort} onClick={() => onEffort(level)}>
              {effortLabel(level)}
            </button>
          ))}
        </div>
      )}
      <hr />
      <MenuItem icon={<Gauge size={14} />} label="View Usage" submenu open={sub === 'usage'} onClick={() => setSub(sub === 'usage' ? null : 'usage')} />
      <MenuItem icon={<Bot size={14} />} label={agent?.name ?? 'Main Agent'} submenu open={sub === 'agents'} onClick={() => setSub(sub === 'agents' ? null : 'agents')} />
      {onOpenModelSettings && (
        <>
          <hr />
          <MenuItem
            icon={<KeyRound size={14} />}
            label="Models & Keys"
            onClick={() => {
              onClose();
              onOpenModelSettings();
            }}
          />
        </>
      )}
    </ComposerMenu>
  );
}

interface CliProps {
  anchor: HTMLElement;
  onClose: () => void;
  catalog: HerdrCliProfile[];
  cliId: string;
  onCli: (id: string) => void;
  model: string;
  onModel: (model: string) => void;
  effort: string;
  onEffort: (effort: string) => void;
}

export function CliMenu({ anchor, onClose, catalog, cliId, onCli, model, onModel, effort, onEffort }: CliProps): ReactElement {
  const groups = groupCliChoices(catalog);
  const current = catalog.find((c) => c.id === cliId);
  return (
    <ComposerMenu anchor={anchor} label="Agent" onClose={onClose}>
      <div className="kp-cm-head">Agent</div>
      <div className="kp-cm-scroll">
        {groups.installed.length === 0 && <p className="kp-cm-empty">No agent CLI is installed on this machine.</p>}
        {groups.installed.map((cli) => (
          <MenuItem key={cli.id} icon={<Terminal size={14} />} label={cli.name} hint={cliStateLabel(cli)} checked={cli.id === cliId} onClick={() => onCli(cli.id)} />
        ))}
        {current?.binaryInstalledLocally && (current.models?.length ?? 0) > 0 && (
          <>
            <hr />
            <div className="kp-cm-head">Model</div>
            {['', ...current.models!].map((name) => (
              <MenuItem
                key={name || 'default'}
                icon={<Cpu size={14} />}
                label={name || 'Its own default'}
                checked={name === model}
                onClick={() => {
                  onModel(name);
                  onClose();
                }}
              />
            ))}
          </>
        )}
        {current?.binaryInstalledLocally && (current.efforts?.length ?? 0) > 0 && (
          <>
            <hr />
            <div className="kp-cm-head">Effort</div>
            <div className="kp-cm-effort" role="group" aria-label="Thinking effort">
              {current.efforts!.map((level) => (
                <button key={level} type="button" aria-pressed={level === effort} onClick={() => onEffort(level)}>
                  {effortLabel(level)}
                </button>
              ))}
            </div>
          </>
        )}
        {groups.unavailable.length > 0 && (
          <>
            <hr />
            <div className="kp-cm-head">Not installed</div>
            {groups.unavailable.map((cli) => (
              <MenuItem key={cli.id} icon={<Terminal size={14} />} label={cli.name} disabled title={cliUnavailableReason(cli)} onClick={() => undefined} />
            ))}
          </>
        )}
      </div>
    </ComposerMenu>
  );
}
