import { githubConnectorProvider } from './providers/github';
import { slackConnectorProvider } from './providers/slack';
import { notionConnectorProvider } from './providers/notion';
import { googleWorkspaceConnectorProvider } from './providers/google-workspace';
import { jiraConnectorProvider } from './providers/jira';
import { bitbucketConnectorProvider } from './providers/bitbucket';
import type { ConnectorDefinition, ConnectorProvider } from './types';

export * from './types';

export const BUILTIN_CONNECTOR_PROVIDERS: ConnectorProvider[] = [
  githubConnectorProvider,
  slackConnectorProvider,
  notionConnectorProvider,
  googleWorkspaceConnectorProvider,
  jiraConnectorProvider,
  bitbucketConnectorProvider
];

export const BUILTIN_CONNECTORS: ConnectorDefinition[] = BUILTIN_CONNECTOR_PROVIDERS.map(
  (provider) => provider.definition
);

const PROVIDER_MAP = new Map<string, ConnectorProvider>(
  BUILTIN_CONNECTOR_PROVIDERS.map((provider) => [provider.definition.id, provider])
);

export function getConnectorProvider(id: string): ConnectorProvider | undefined {
  return PROVIDER_MAP.get(id);
}
