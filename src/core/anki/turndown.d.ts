// turndown ships no types and @types/turndown is not a dependency: the slice we use.
declare module 'turndown' {
  interface Options {
    headingStyle?: 'setext' | 'atx'
    codeBlockStyle?: 'indented' | 'fenced'
    emDelimiter?: '_' | '*'
    bulletListMarker?: '-' | '+' | '*'
  }
  interface Rule {
    filter: string | string[] | ((node: HTMLElement) => boolean)
    replacement: (content: string, node: HTMLElement) => string
  }
  export default class TurndownService {
    constructor(options?: Options)
    addRule(key: string, rule: Rule): this
    remove(filter: string | string[]): this
    turndown(html: string): string
    escape(text: string): string
  }
}
