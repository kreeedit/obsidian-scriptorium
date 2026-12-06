/**
 * Hackily exposes undocumented parts of the Obsidian implementation for our use.
 */

import { Vault } from 'obsidian';

export interface VaultExt extends Vault {
  getConfig(key: string): unknown;
}
