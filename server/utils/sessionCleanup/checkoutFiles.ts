import { CHECK_WORKTREE, MOUNTS_CLEAR } from '../pmRebuildable'
import { workspaceCheck } from './herdr'

// Check nested repositories (including bare ones) and ignored work.
// Nothing from the ignored files leaves the machine.
const files = String.raw`use strict;
use warnings FATAL => 'all';
use Digest::SHA;
use Fcntl ':mode';
use Time::HiRes ();
my ($repo, $dir, $admin, $seen, @folders) = @ARGV;
# Every entry's identity, size and times: a second walk that finds the same
# digest proves that nothing was written since the first, without reading again.
my $digest = Digest::SHA->new(256);
sub note {
  my ($name, @s) = @_;
  $digest->add("$name\0", join(':', @s[0, 1, 2, 7], map { sprintf '%.6f', $_ } @s[9, 10]), "\0");
}
my %rebuildable;
for my $folder (@folders) {
  next if $folder =~ m{^[/~]|[\r\n\t]|(?:^|/)(?:\.\.|\.git)(?:/|\z)}i;
  my $path = join '/', grep { length && $_ ne '.' } split '/', $folder;
  $rebuildable{$path} = 1 if length $path;
}
my (%tracked, %ignored);
sub keep { print "$_[0]\n"; exit 3 }
for (qw(index.lock HEAD.lock MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply sequencer BISECT_START)) {
  keep('Git operation in progress') if -e "$admin/$_" || -l "$admin/$_";
}
open my $index, '-|', 'git', '-C', $dir, 'ls-files', '-v', '-z' or die;
{
  local $/ = "\0";
  while (<$index>) {
    chomp or die;
    s/^H // or keep('Git may be hiding local changes');
    $tracked{$_} = 1;
  }
}
close $index or die;
# Positive Git evidence for each leaf, including under ignored directories.
open my $others, '-|', 'git', '-C', $dir, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z' or die;
{
  local $/ = "\0";
  while (<$others>) {
    chomp or die;
    $ignored{$_} = 1;
  }
}
close $others or die;
sub hash_file {
  my ($path) = @_;
  open my $fh, '<', $path or die;
  my $hash = Digest::SHA->new(256)->addfile($fh)->hexdigest;
  close $fh or die;
  return $hash;
}
sub same_in_main {
  my ($relative, $size) = @_;
  my $other = $repo;
  for (split '/', $relative) {
    $other .= "/$_";
    return 0 if -l $other;
  }
  my @s = Time::HiRes::lstat($other) or return 0;
  note($other, @s);
  return S_ISREG($s[2]) && $s[7] == $size && (length $seen || hash_file($other) eq hash_file("$dir/$relative"));
}
# A build cache or a Python environment says so itself, in a file its tool writes.
sub marked {
  my ($path) = @_;
  for (['CACHEDIR.TAG', qr/\ASignature: 8a477f597d28d172789f06886806bc55/], ['pyvenv.cfg', qr/^home\s*=.*^version(?:_info)?\s*=/ms]) {
    my ($name, $proof) = @$_;
    next if -l "$path/$name" || !-f "$path/$name";
    open my $fh, '<', "$path/$name" or die;
    read($fh, my $text, 4096) // die;
    return 1 if $text =~ $proof;
  }
  return 0;
}
sub walk {
  my ($relative, $output) = @_;
  my $path = length($relative) ? "$dir/$relative" : $dir;
  my @s = Time::HiRes::lstat($path) or die;
  note($relative, @s);
  if (S_ISDIR($s[2])) {
    $output ||= $rebuildable{$relative} || $relative =~ m{(?:^|/)(?:node_modules|\.nuxt|\.output|\.next|\.turbo|\.vite|\.svelte-kit|\.astro|\.wrangler/tmp|coverage|test-results|playwright-report|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)\z};
    opendir my $dh, $path or die;
    my (%names, @entries);
    while (1) {
      $! = 0;
      my $name = readdir $dh;
      if (!defined $name) { die if $!; last }
      push @entries, $name unless $name eq '.' || $name eq '..';
    }
    closedir $dh or die;
    $output ||= length $relative && marked($path);
    for my $name (sort @entries) {
      keep('Contains another checkout') if lc($name) eq '.git' && ($relative ne '' || $name ne '.git');
      $names{lc $name} = 1 if $name =~ /^(head|objects|refs)$/i;
      walk(length($relative) ? "$relative/$name" : $name, $output);
    }
    keep('Contains another repository') if keys(%names) == 3;
    return;
  }
  return if $relative eq '.git' || $tracked{$relative};
  # Only what a tool always writes again gets an exception, or a folder the
  # project shares: never a name that can hold work (dist, out, vendor), nor an
  # environment or database file inside. Unknown ignored paths need an identical copy.
  keep('Uncommitted or untracked files') unless $ignored{$relative};
  return if ($output || $relative =~ m{(?:\.tsbuildinfo|(?:^|/)(?:\.eslintcache|\.DS_Store))\z})
    && $relative !~ m{(?:^|/)\.env|\.(?:db|sqlite\d*|db3|duckdb|mdb|sql|rdb|pem|key)(?:[.\-/]|$)|(?:^|/)(?:data|databases?|\.ssh|\.npmrc|\.netrc)(?:/|$)}i
    && (S_ISREG($s[2]) || S_ISLNK($s[2]));
  keep('Ignored files differ from the main checkout') unless S_ISREG($s[2]) && same_in_main($relative, $s[7]);
}
walk('', 0);
$digest = $digest->hexdigest;
keep('The checkout changed during the check') if length $seen && $seen ne $digest;
print $digest;`

// The first pass returns the inspected commit and the digest of what it read.
// Only the second pass, pinned to both, may remove the checkout through the tool
// that created it: it is quick, so the checks made just before it still hold.
export const CHECKOUT_FILES = String.raw`repo=$1 dir=$2 head=$3 identity=$4 workspace=$5 oid=${'$'}{6%% *} seen=${'$'}{6#* } witness=$7 pane=$8 state=$9
keep() { printf '%s\n' "$1"; exit 3; }
export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1
${CHECK_WORKTREE}
[ "$repo" = "$1" ] && [ "$(git -C "$repo" rev-parse --absolute-git-dir)" = "$common" ] || keep 'The main checkout changed'
${MOUNTS_CLEAR}
target=$dir
mounts_clear || exit 3
ownership() {
  [ -f "$admin/wherdr-owner" ] && [ ! -L "$admin/wherdr-owner" ] &&
    [ "$(cat "$admin/wherdr-owner")" = "$witness" ] || keep 'Could not verify checkout ownership'
  node - "$repo" "$dir" "$admin" "$head" "$identity" "$workspace" "$pane" "$state" <<'NODE'
const { execFileSync } = require('node:child_process')
const { lstatSync } = require('node:fs')
const [repo, dir, admin, head, identity, workspace, pane, state] = process.argv.slice(2)
if (workspace) {
  const check = ${workspaceCheck}
  if (check(repo, dir, head.slice('refs/heads/'.length), workspace, JSON.parse(pane)) !== state) process.exit(4)
}
const actual = [dir, admin].map(path => {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory()) process.exit(1)
  return stat.dev + ':' + stat.ino
}).join(':')
if (actual !== identity) process.exit(1)
NODE
  case $? in 0) ;; 4) keep 'Herdr workspace changed or is not empty' ;; *) keep 'Could not verify checkout ownership' ;; esac
}
check_head() {
  if [ "$head" = '*' ]; then
    git -C "$dir" symbolic-ref -q HEAD >/dev/null; [ $? = 1 ] || keep 'The checkout changed branch'
  fi
  current=$(git -C "$dir" rev-parse --verify HEAD) || exit 1
  [ -z "$oid" ] || [ "$current" = "$oid" ] || keep 'The checkout changed commit'
}
ownership
check_head
# Removing the checkout drops its own HEAD reflog, the only trace of a commit
# made on a detached HEAD that was then left.
heads=$(git -C "$dir" log -g --format=%H HEAD) || exit 1
if [ -n "$heads" ]; then
  lost=$({ printf '%s\n' "$heads" "^$current"; git -C "$repo" for-each-ref --format='^%(objectname)' && git -C "$repo" log -g --format='^%H' --branches || echo unreadable; } |
    git -C "$dir" rev-list --max-count=1 --ignore-missing --stdin) || exit 1
  [ -z "$lost" ] || keep 'It has commits that no branch holds'
fi
clean() {
  changes=$(git -C "$dir" -c core.fsmonitor=false -c core.untrackedCache=false status --porcelain --untracked-files=all --ignore-submodules=none 2>&1) || exit 1
  [ -z "$changes" ] || keep 'Uncommitted or untracked files'
}
clean
shift 9 || exit 1
digest=$(perl - "$repo" "$dir" "$admin" "$seen" "$@" <<'PERL'
${files}
PERL
) || { [ $? = 3 ] && keep "$digest"; exit 1; }
if [ -n "$oid" ]; then
  clean
  verify_tree
  check_head
  ownership
  session_allowed || keep 'Cleanup paused'
  if [ -n "$workspace" ] && [ "$state" != closed ]; then
    herdr worktree remove --workspace "$workspace" >/dev/null || keep 'Herdr could not remove the checkout'
  else
    git -C "$repo" worktree remove -- "$dir" || keep 'Git could not remove the checkout'
  fi
  [ ! -e "$dir" ] && [ ! -L "$dir" ] || keep 'The checkout still exists'
fi
printf '%s %s\n' "$current" "$digest"`