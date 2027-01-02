import { PATH_USERS } from '../../../shared/pm/procs'
import type { CleanupContext } from './context'

// A root-owned runtime can hold a folder through a different mount namespace.
// Inspect only mount metadata, including stopped containers, never their env.
const CHECK = String.raw`cd / || exit 2
platform=$(uname -s) || exit 2
case "$platform" in Linux|Darwin) ;; *) exit 2 ;; esac
[ -d "$1" ] && [ "$(cd -P "$1" && pwd -P)" = "$1" ] || exit 2
${PATH_USERS}
dir=$1
shift
path_users "$dir" strict "$@" || exit $?
perl -MJSON::PP -MCwd=abs_path -e '
  my ($dir, $os) = @ARGV;
  $ENV{LC_ALL} = "C";
  my $denied = 0;
  sub unknown { exit 3 }
  sub under { $_[0] eq $_[1] || $_[1] eq "/" || index($_[0], "$_[1]/") == 0 }
  sub command {
    my $pid = open my $fh, "-|";
    defined $pid or unknown();
    if (!$pid) {
      if ($_[0] =~ /^(docker|podman|nerdctl)$/) { open STDERR, ">&", STDOUT or exit 127 }
      exec @_ or exit 127;
    }
    my @lines = <$fh>;
    unless (close $fh) {
      # Only a denied local runtime socket permits the narrower host check.
      unknown() unless ($? & 127) == 0 && $_[0] =~ /^(docker|podman|nerdctl)$/ &&
        @lines == 1 && $lines[0] =~ /permission denied/i &&
        $lines[0] =~ m{\bunix(?:://|\s+)/\S+\.sock\b}i && $lines[0] =~ /connect|dial/i;
      $denied++;
      return ();
    }
    chomp @lines;
    return @lines;
  }
  my %needed;
  for (command("ps", "-A", "-o", "comm=")) {
    $needed{docker} = 1 if m{(?:^|/)dockerd$};
    $needed{podman} = 1 if m{(?:^|/)(?:podman|conmon)$};
    $needed{nerdctl} = 1 if m{(?:^|/)containerd$} && !-S "/var/run/docker.sock";
  }
  $needed{docker} = 1 if -S "/var/run/docker.sock";
  $needed{podman} = 1 if -S "/run/podman/podman.sock";
  for my $cli (qw(docker podman nerdctl)) {
    unless (grep { -x "$_/$cli" } split /:/, $ENV{PATH}) {
      unknown() if $needed{$cli};
      next;
    }
    my @ids = command($cli, "ps", "-aq");
    next unless @ids;
    unknown() if grep { !/^[a-f0-9]+$/ } @ids;
    my $before = $denied;
    my @lines = command($cli, "inspect", "--format", "{{json .Mounts}}", @ids);
    next if $denied != $before;
    unknown() unless @lines == @ids;
    for my $line (@lines) {
      my $mounts = eval { decode_json($line) };
      unknown() unless ref $mounts eq "ARRAY";
      for my $m (@$mounts) {
        unknown() unless ref $m eq "HASH" && $m->{Type};
        next unless $m->{Type} eq "bind";
        my $source = $m->{Source};
        unknown() unless $source =~ m{^/};
        utf8::encode($source);
        my $root = abs_path($source) // unknown();
        exit 4 if under($root, $dir) || under($dir, $root);
      }
    }
  }
  if ($denied) {
    # Without the runtime, a container can hold any folder above this one: only
    # a machine that runs none is clear. A Mac runs them where ps cannot see.
    unknown() if $os eq "Darwin";
    my ($self, $running) = (0, 0);
    for (command("ps", "-A", "-o", "pid=,comm=")) {
      my ($pid, $comm) = /^\s*(\d+)\s+(.+)$/ or unknown();
      $self = 1 if $pid == $$;
      $running = 1 if $comm =~ m{(?:^|/)(?:containerd-shim\S*|conmon)$};
    }
    $self or unknown();
    exit 5 if $running;
  }
' -- "$dir" "$platform" || exit $?
printf 'clear\n'`

export async function processRefusal(ctx: CleanupContext, path: string, shell?: number): Promise<string | undefined> {
  const unknown = 'Could not check processes and open files'
  if (!path.startsWith('/') || path === '/' || /[\r\n\0]/.test(path)) return unknown
  try {
    const args = [path]
    const addRoot = (pid: number) => {
      if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid process ID')
      args.push(String(pid))
    }
    if (shell !== undefined) {
      addRoot(shell)
      args.push(`cwd=${shell}`)
    }
    if (ctx.ownerPid !== undefined) addRoot(ctx.ownerPid)
    for (const pid of await ctx.terminalPids?.() ?? []) addRoot(pid)
    const { code, out, err } = await ctx.exec(CHECK, args, 20)
    const hidden = /^hidden (\d+) (\d+)$/m.exec(out)
    if (hidden) ctx.note?.(`Could not inspect ${hidden[1]} processes: ${hidden[2]} of this user, ${Number(hidden[1]) - Number(hidden[2])} of other users`)
    const evidence = /^(?:unreadable PID \d+ under PID \d+|incomplete (?:ancestry|lsof) for PID \d+|a process is using the worktree \(PID \d+\))$/m.exec(out)
    if (evidence) ctx.note?.(evidence[0])
    if (code === 1 && out.startsWith('a process is using')) return 'A process is using this folder'
    if (code === 5) return 'A container may be using it'
    if (code === 3) return 'Could not check container mounts'
    if (code === 4) return 'This folder overlaps a container bind mount'
    if (code !== 0 || err || !/^(?:hidden \d+ \d+\n)?clear$/.test(out.trim())) {
      if (!evidence) ctx.note?.(`Process inventory incomplete (exit ${code})`)
      return unknown
    }
  } catch {
    ctx.note?.('Could not read terminal or process inventory')
    return unknown
  }
}
