import { app } from 'electron';
import { CliExit } from './cli-session';

// `harbor0 webdav …` runs the WebDAV server in the terminal, `harbor0 mcp` connects an AI app
// over stdio; anything else opens the app.
// Packaged apps get their arguments after the executable, development runs after `electron .`.
const args = process.argv.slice(app.isPackaged ? 1 : 2);
// A command that stops on purpose throws CliExit after printing why; anything else is a bug.
const stopped = (error: unknown) => {
  if (!(error instanceof CliExit)) throw error;
};
if (args[0] === 'webdav')
  void import('./webdav-cli').then(({ runWebdavCli }) =>
    runWebdavCli(args.slice(1)).catch(stopped),
  );
else if (args[0] === 'mcp')
  void import('./mcp-cli').then(({ runMcpCli }) => runMcpCli(args.slice(1)).catch(stopped));
else void import('./main');
