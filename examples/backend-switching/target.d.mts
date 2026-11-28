export type ExampleConfig = {
  readonly branch: string
  readonly nativeRemote: string
  readonly owner: string
  readonly prefix: string
  readonly repo: string
  readonly token: string
}

export function defaultNativeRemote(owner: string, repo: string): string

export function nativeRemoteFor(input: {
  readonly owner: string
  readonly repo: string
  readonly override: string | undefined
}): string

export function resolveExampleConfig(
  env: Readonly<Record<string, string | undefined>>,
): ExampleConfig

export function refuseUnintendedTarget(
  config: ExampleConfig,
  fetchImpl?: (url: string, init: { headers: Record<string, string> }) => Promise<Response>,
): Promise<void>
