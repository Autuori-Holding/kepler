// The model pill's menu helpers and the menu of a single agent. With the Orchestrator the menu itself
// is `ModelMenuPanel`, loaded when it opens.
import { type ReactElement } from 'react';
import { Cpu, Terminal } from 'lucide-react';
import type { ChatOptions, HerdrCliProfile } from '../../../../../shared/commandCenter';
import { cliStateLabel, cliUnavailableReason, groupCliChoices } from '../../composerCliChoices';
import { ComposerMenu, MenuItem } from './ComposerMenu';

type ChatModel = ChatOptions['models'][number];

export const effortLabel = (effort: string): string =>
  effort === 'xhigh' ? 'Extra high' : effort ? effort[0]!.toUpperCase() + effort.slice(1) : '';

/** The model that will answer: the one picked, else the configured one. */
export function activeModel(options: ChatOptions | null, selected: string): ChatModel | undefined {
  const wanted = selected && selected !== 'auto' ? selected : options?.default_model;
  return options?.models.find((model) => model.id === wanted);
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
