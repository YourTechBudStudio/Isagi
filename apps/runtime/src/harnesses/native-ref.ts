/**
 * An opaque native session identity (ADR 0007). Only harness folders and the launchers read its value; every other
 * module holds it as a token that crosses modules only inside a `ResumePlan`.
 */
const key: unique symbol = Symbol('NativeRef');

export interface NativeRef {
  readonly [key]: string;
}

export const nativeRef = (value: string): NativeRef => ({ [key]: value });

export const nativeValue = (ref: NativeRef): string => ref[key];
