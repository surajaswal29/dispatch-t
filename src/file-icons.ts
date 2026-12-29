import manifestJson from 'material-icon-theme/dist/material-icons.json';

import { type IconManifest, resolveIconName } from './format.ts';

const manifest = manifestJson as unknown as IconManifest & { iconDefinitions: Record<string, { iconPath: string }> };

const ICON_DIR = '/node_modules/material-icon-theme/icons';

/** Every Material icon as a served URL. Eager so the tree can pick an icon while it renders a row;
 *  in dev each SVG is only fetched when a row shows it. */
const ICON_URLS = import.meta.glob<string>('/node_modules/material-icon-theme/icons/*.svg', {
  query: '?url',
  import: 'default',
  eager: true,
});

/** VS Code's Material Icon Theme icon for a file or folder (folders have open and closed variants). */
export function iconUrl(name: string, isDir: boolean, expanded: boolean): string {
  const iconName = resolveIconName(manifest, name, isDir, expanded);
  const file = manifest.iconDefinitions[iconName]?.iconPath.split('/').pop();
  return (file && ICON_URLS[`${ICON_DIR}/${file}`]) || '';
}
