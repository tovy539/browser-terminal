/**
 * better-sqlite3 没有自带类型声明，项目里也未安装 @types/better-sqlite3。
 * 本文件提供最简声明，仅覆盖本项目用到的 API，避免 tsc 报错。
 */
declare module 'better-sqlite3' {
  interface RunResult {
    changes: number;
    lastInsertRowid: number | bigint;
  }
  interface Statement {
    run(...params: unknown[]): RunResult;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  }
  interface Database {
    pragma(source: string): unknown;
    exec(source: string): void;
    prepare(source: string): Statement;
  }
  const Database: new (file: string) => Database;
  export default Database;
}