import type { HerdrCliProfile } from '../../../shared/commandCenter';

export interface CliChoiceGroups {
  installed: HerdrCliProfile[];
  unavailable: HerdrCliProfile[];
}

/**
 * The composer only offers a CLI it can actually launch. The probe proves the binary exists; sign-in
 * is not checked, so the label says "Installed" and never "Ready".
 */
export function groupCliChoices(catalog: readonly HerdrCliProfile[]): CliChoiceGroups {
  const installed: HerdrCliProfile[] = [];
  const unavailable: HerdrCliProfile[] = [];
  for (const cli of catalog) {
    if (cli.binaryInstalledLocally) installed.push(cli);
    else unavailable.push(cli);
  }
  return { installed, unavailable };
}

export function cliUnavailableReason(cli: HerdrCliProfile): string {
  return `${cli.name} is not installed on this machine. Install the ${cli.binary} binary to use it.`;
}

export function cliStateLabel(cli: HerdrCliProfile): string {
  if (!cli.binaryInstalledLocally) return 'Not installed';
  const version = cli.localVersion ? ` ${cli.localVersion}` : '';
  const models =
    (cli.models?.length ?? 0) > 0
      ? `${cli.models?.length} models`
      : cli.modelsOpen
        ? 'open model list'
        : 'own model picker';
  return `Installed${version} · sign-in unverified · ${models}`;
}
