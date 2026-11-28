import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';

export async function exportText(name: string, text: string): Promise<void> {
  const file = new File(Paths.cache, name);
  if (file.exists) file.delete();
  file.create();
  file.write(text);
  await Sharing.shareAsync(file.uri, { mimeType: 'text/plain', dialogTitle: 'Share SaveSama logs' });
}
