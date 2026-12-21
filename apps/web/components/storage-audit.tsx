'use client';
import { useState } from 'react';
import { FileSpreadsheet } from 'lucide-react';
import type { ApiClient } from '@harbor/api-client';
import { downloadStorageAudit } from '../lib/storage-audit';
import { Alert } from './ui/alert';
import { Button } from './ui/button';

/**
 * The foot of the storage meter: what counts toward storage, and a link that downloads a CSV of
 * every stored file version behind the total.
 */
export function StorageFoot({ api }: { api: ApiClient }) {
  const [state, setState] = useState<
    | { kind: 'idle' }
    | { kind: 'running' }
    | { kind: 'done'; count: number }
    | { kind: 'error'; message: string }
  >({ kind: 'idle' });
  const run = async () => {
    setState({ kind: 'running' });
    try {
      setState({ kind: 'done', count: await downloadStorageAudit(api) });
    } catch (e) {
      setState({ kind: 'error', message: (e as Error).message });
    }
  };
  return (
    <>
      <div className="storage-foot">
        <span>
          {state.kind === 'done'
            ? `Downloaded an audit of ${state.count.toLocaleString()} file ${state.count === 1 ? 'version' : 'versions'}.`
            : 'Counts your files, version history, backups, trash and sent transfers.'}
        </span>
        <Button
          variant="ghost"
          size="sm"
          title="A spreadsheet of every file version counted toward your storage"
          onClick={() => void run()}
          disabled={state.kind === 'running'}
        >
          <FileSpreadsheet aria-hidden="true" />
          {state.kind === 'running' ? 'Preparing audit…' : 'Download audit'}
        </Button>
      </div>
      {state.kind === 'error' && <Alert tone="error">{state.message}</Alert>}
    </>
  );
}
