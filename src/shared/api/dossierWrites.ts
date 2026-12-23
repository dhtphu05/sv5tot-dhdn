type WriteKind = 'draft' | 'submit' | 'save';
type Write = {
  kind: WriteKind;
  operation: () => Promise<unknown>;
  started: boolean;
  result: Promise<unknown>;
};

const tails = new Map<string, Write>();

export function hasPendingDossierWrite(key: string): boolean {
  return tails.has(key);
}

// One key identifies a track and dossier. Only replace drafts that have not started.
export function queueDossierWrite<T>(
  key: string,
  operation: () => Promise<T>,
  kind: WriteKind
): Promise<T> {
  const previous = tails.get(key);
  if (previous?.kind === 'submit') {
    return Promise.reject(new Error('Hồ sơ đang được gửi. Vui lòng chờ xác nhận.'));
  }
  if (kind === 'draft' && previous?.kind === 'draft' && !previous.started) {
    previous.operation = operation;
    return previous.result as Promise<T>;
  }
  const run = async () => {
    write.started = true;
    try {
      return await write.operation();
    } finally {
      if (tails.get(key) === write) tails.delete(key);
    }
  };
  const write: Write = {
    kind, operation, started: false,
    result: previous ? previous.result.then(run, run) : Promise.resolve().then(run),
  };
  tails.set(key, write);
  return write.result as Promise<T>;
}
