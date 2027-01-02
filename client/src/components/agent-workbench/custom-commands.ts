/** The prompt a project command sends: `$ARGUMENTS` replaced, or the arguments appended when it has none. */
export function expandCustomCommand(body: string, args: string): string {
  if (body.includes('$ARGUMENTS')) return body.split('$ARGUMENTS').join(args)
  return args ? `${body}\n\n${args}` : body
}
