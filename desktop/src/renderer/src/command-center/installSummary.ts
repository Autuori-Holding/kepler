// What an install brings onto this machine, read from the listing itself. Nothing is inferred beyond it.
export interface InstallSummary {
  name: string;
  kind: 'skill' | 'MCP server' | 'plugin';
  publisher: string;
  source: string;
  /** False for public registries: the dialog says so before anything runs. */
  reviewed: boolean;
  can: string[];
}

export function skillSummary(item: { name: string; requiredCapabilities: string[] }): InstallSummary {
  return {
    name: item.name,
    kind: 'skill',
    publisher: 'Kepler',
    source: 'Bundled with this app',
    reviewed: true,
    can: [
      'Add written instructions that agents can load. It is marked approved on install.',
      ...(item.requiredCapabilities.length > 0 ? [`Asks for: ${item.requiredCapabilities.join(', ')}`] : []),
    ],
  };
}

function connection(endpoint: string | undefined, command: string | undefined): string {
  if (endpoint) return `Connect to ${endpoint}. What the agent sends to its tools goes to that address.`;
  if (command) return `Run this program on your machine: ${command}`;
  return 'No address or command is declared.';
}

export function curatedMcpSummary(item: {
  name: string;
  transport: 'http' | 'stdio';
  defaultEndpointUrl?: string;
  defaultCommand?: string;
  tools: string[];
  secretEnvVar?: string;
}): InstallSummary {
  return {
    name: item.name,
    kind: 'MCP server',
    publisher: 'Listed in the Kepler catalog',
    source: 'Built-in catalog',
    reviewed: true,
    can: [
      connection(item.transport === 'http' ? item.defaultEndpointUrl : undefined, item.defaultCommand),
      ...(item.tools.length > 0 ? [`Offer these tools: ${item.tools.join(', ')}`] : []),
      ...(item.secretEnvVar ? [`Needs a secret you provide later: ${item.secretEnvVar}`] : []),
    ],
  };
}

export function registryMcpSummary(entry: { name: string; version: string; source?: string; remote?: string }): InstallSummary {
  const url = entry.remote ?? entry.source;
  const endpoint = url?.startsWith('https://') ? url : undefined;
  return {
    name: entry.name,
    kind: 'MCP server',
    publisher: entry.name.includes('/') ? entry.name.split('/')[0]! : 'Unknown',
    source: `Public MCP registry, version ${entry.version || 'unknown'}`,
    reviewed: false,
    can: [connection(endpoint, endpoint ? undefined : `npx -y ${entry.name}`)],
  };
}

export function curatedPluginSummary(item: {
  name: string;
  publisher: string;
  version: string;
  secretEnvVar?: string;
  setupHint?: string;
}): InstallSummary {
  return {
    name: item.name,
    kind: 'plugin',
    publisher: item.publisher,
    source: `Built-in catalog, version ${item.version}`,
    reviewed: true,
    can: [
      'Add its features to this workspace.',
      ...(item.secretEnvVar ? [`Needs a secret you provide later: ${item.secretEnvVar}`] : []),
      ...(item.setupHint ? [item.setupHint] : []),
    ],
  };
}

export function extensionSummary(ext: { namespace: string; name: string; title: string; version: string }): InstallSummary {
  return {
    name: ext.title || ext.name,
    kind: 'plugin',
    publisher: ext.namespace,
    source: `Open VSX, version ${ext.version || 'unknown'}`,
    reviewed: false,
    can: ['Register this editor extension in the workspace.'],
  };
}
