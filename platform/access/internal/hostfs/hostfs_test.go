package hostfs

import (
	"io"
	"io/fs"
	"os"
	"strings"
	"syscall"
	"testing"
)

const (
	sentinel = "SENTINEL-TOKEN-NOT-REAL"
	acct     = "0123456789abcdef0123456789abcdef"
	gid      = "00000000-0000-0000-0000-000000000000"
)

type call struct {
	path string
	uid  int
	gid  int
	mode fs.FileMode
}

type fakeFS struct {
	nodes   map[string]Info
	content map[string]string
	euid    int
	groups  map[string]Group
	primary []int
	chowns  []call
	chmods  []call
}

type nopCloser struct{}

func (nopCloser) Close() error { return nil }

func (f *fakeFS) Lstat(p string) (Info, error) {
	i, ok := f.nodes[p]
	if !ok {
		return Info{}, fs.ErrNotExist
	}
	return i, nil
}
func (f *fakeFS) ReadFile(p string) ([]byte, error) {
	c, ok := f.content[p]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return []byte(c), nil
}
func (f *fakeFS) MkdirAll(p string, perm fs.FileMode) error {
	f.nodes[p] = Info{Mode: fs.ModeDir | perm}
	return nil
}
func (f *fakeFS) Chown(p string, uid, g int) error {
	i := f.nodes[p]
	i.UID, i.GID = uid, g
	f.nodes[p] = i
	f.chowns = append(f.chowns, call{path: p, uid: uid, gid: g})
	return nil
}
func (f *fakeFS) Chmod(p string, m fs.FileMode) error {
	i := f.nodes[p]
	i.Mode = i.Mode&fs.ModeType | m&^fs.ModeType
	if i.Mode&fs.ModeDir != 0 {
		i.Mode = fs.ModeDir | m&^fs.ModeType
	}
	f.nodes[p] = i
	f.chmods = append(f.chmods, call{path: p, mode: m})
	return nil
}
func (f *fakeFS) OpenFile(p string, flag int, perm fs.FileMode) (io.Closer, error) {
	f.nodes[p] = Info{Mode: perm}
	return nopCloser{}, nil
}
func (f *fakeFS) Geteuid() int { return f.euid }
func (f *fakeFS) LookupGroup(name string) (Group, bool, error) {
	g, ok := f.groups[name]
	return g, ok, nil
}
func (f *fakeFS) PrimaryGIDs() ([]int, error) { return f.primary, nil }

// goodFS is a fully valid host: every Check passes.
func goodFS() *fakeFS {
	return &fakeFS{
		euid: 0,
		nodes: map[string]Info{
			TokenDir:     {Mode: fs.ModeDir | 0o750, UID: 0, GID: AccessGID},
			TokenFile:    {Mode: 0o640, UID: 0, GID: AccessGID},
			GroupEnvFile: {Mode: 0o640, UID: 0, GID: AccessGID},
			StateDir:     {Mode: fs.ModeDir | fs.ModeSetgid | 0o770, UID: 0, GID: AccessGID},
			AuditFile:    {Mode: 0o660, UID: 0, GID: AccessGID},
			LockFile:     {Mode: 0o660, UID: 0, GID: AccessGID},
		},
		content: map[string]string{
			TokenFile:    sentinel + "\n",
			GroupEnvFile: "ACCESS_ACCOUNT_ID=" + acct + "\nACCESS_GROUP_ID=" + gid + "\n",
		},
		groups:  map[string]Group{GroupName: {Name: GroupName, GID: AccessGID}},
		primary: []int{0, 1000},
	}
}

func TestAccessGIDNotForbidden(t *testing.T) {
	if forbiddenGIDs[AccessGID] {
		t.Fatalf("AccessGID %d is in forbiddenGIDs", AccessGID)
	}
}

func TestLoadConfigOK(t *testing.T) {
	cfg, err := LoadConfig(goodFS())
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Token != sentinel || cfg.AccountID != acct || cfg.GroupID != gid {
		t.Fatalf("unexpected config (token redacted): account=%q group=%q", cfg.AccountID, cfg.GroupID)
	}
}

const (
	adminGID = "11111111-1111-1111-1111-111111111111"
	baseEnv  = "ACCESS_ACCOUNT_ID=" + acct + "\nACCESS_GROUP_ID=" + gid + "\n"
)

func envFS(content string) *fakeFS {
	f := goodFS()
	f.content[GroupEnvFile] = content
	return f
}

func TestAdminGroupID(t *testing.T) {
	cfg, err := LoadConfig(envFS(baseEnv + "ACCESS_ADMIN_GROUP_ID=" + adminGID + "\n"))
	if err != nil || cfg.AdminGroupID != adminGID {
		t.Fatalf("three-line LoadConfig: err=%v admin=%q", err, cfg.AdminGroupID)
	}
	cfg, err = LoadConfig(goodFS())
	if err != nil || cfg.AdminGroupID != "" {
		t.Fatalf("two-line LoadConfig: err=%v admin=%q", err, cfg.AdminGroupID)
	}
	// any order
	cfg, err = LoadPortalConfig(envFS("ACCESS_ADMIN_GROUP_ID=" + adminGID + "\nACCESS_GROUP_ID=" + gid + "\nACCESS_ACCOUNT_ID=" + acct + "\n"))
	if err != nil || cfg.AdminGroupID != adminGID {
		t.Fatalf("portal reordered: err=%v admin=%q", err, cfg.AdminGroupID)
	}
	_, err = LoadPortalConfig(goodFS())
	if err == nil || !strings.Contains(err.Error(), "ACCESS_ADMIN_GROUP_ID is missing") {
		t.Fatalf("portal two-line: %v", err)
	}
}

func TestAdminLineSoftProblems(t *testing.T) {
	adm := "ACCESS_ADMIN_GROUP_ID=" + adminGID + "\n"
	cases := map[string]struct{ content, reason string }{
		"non-uuid":  {baseEnv + "ACCESS_ADMIN_GROUP_ID=" + sentinel + "\n", "must be a lowercase UUID"},
		"equal":     {baseEnv + "ACCESS_ADMIN_GROUP_ID=" + gid + "\n", "must differ from ACCESS_GROUP_ID"},
		"quoted":    {baseEnv + "ACCESS_ADMIN_GROUP_ID=\"" + adminGID + "\"\n", "must be a lowercase UUID"},
		"upper":     {baseEnv + "ACCESS_ADMIN_GROUP_ID=" + "ABCDEF00-1111-1111-1111-111111111111\n", "must be a lowercase UUID"},
		"duplicate": {baseEnv + adm + adm, "duplicate ACCESS_ADMIN_GROUP_ID"},
		"fourth":    {baseEnv + adm + "FOURTH=" + sentinel + "\n", "unexpected line 4 in group.env"},
		"typo":      {baseEnv + "ACCESS_ADMIN_GROUP_IDD=" + sentinel + "\n", "unexpected line 3 in group.env"},
		"extra":     {baseEnv + "EXTRA=1\n", "unexpected line 3 in group.env"},
		"no equals": {baseEnv + sentinel + "\n", "unexpected line 3 in group.env"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			cfg, err := LoadConfig(envFS(c.content))
			if err != nil || cfg.AdminGroupID != "" || cfg.GroupID != gid {
				t.Fatalf("LoadConfig: err=%v admin=%q", err, cfg.AdminGroupID)
			}
			_, err = LoadPortalConfig(envFS(c.content))
			if err == nil || !strings.Contains(err.Error(), c.reason) || !strings.Contains(err.Error(), "README") {
				t.Fatalf("LoadPortalConfig: %v", err)
			}
			if strings.Contains(err.Error(), sentinel) || strings.Contains(err.Error(), acct) {
				t.Fatalf("error leaks a value: %v", err)
			}
			found := false
			for _, p := range Check(envFS(c.content)) {
				if p.Subject == GroupEnvFile && strings.Contains(p.Reason, c.reason) {
					found = true
				}
			}
			if !found {
				t.Fatalf("Check reports no FAIL with %q", c.reason)
			}
		})
	}
}

func TestRequiredKeysStayHardInEveryEntryPoint(t *testing.T) {
	adm := "ACCESS_ADMIN_GROUP_ID=" + adminGID + "\n"
	cases := map[string]string{
		"missing account": "ACCESS_GROUP_ID=" + gid + "\n" + adm,
		"missing group":   "ACCESS_ACCOUNT_ID=" + acct + "\n" + adm,
		"duplicate group": baseEnv + "ACCESS_GROUP_ID=" + gid + "\n" + adm,
		"duplicate acct":  baseEnv + "ACCESS_ACCOUNT_ID=" + acct + "\n" + adm,
	}
	for name, content := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := LoadConfig(envFS(content)); err == nil {
				t.Fatal("LoadConfig accepted it")
			}
			if _, err := LoadPortalConfig(envFS(content)); err == nil || strings.Contains(err.Error(), acct) {
				t.Fatalf("LoadPortalConfig: %v", err)
			}
			if len(Check(envFS(content))) == 0 {
				t.Fatal("Check passed it")
			}
		})
	}
}

func TestReportingOrder(t *testing.T) {
	// hard (duplicate required key) plus soft (bad admin line): hard wins everywhere, hard listed before soft.
	content := baseEnv + "ACCESS_GROUP_ID=" + gid + "\nACCESS_ADMIN_GROUP_ID=bad\n"
	for _, load := range []func(FS) (Config, error){LoadConfig, LoadPortalConfig} {
		_, err := load(envFS(content))
		if err == nil || !strings.Contains(err.Error(), "duplicate ACCESS_GROUP_ID") {
			t.Fatalf("want hard refusal, got %v", err)
		}
	}
	hardSeen := false
	for _, p := range Check(envFS(content)) {
		if strings.Contains(p.Reason, "ACCESS_ADMIN_GROUP_ID") {
			t.Fatalf("soft problem reported alongside a hard one: %v", p)
		}
		if strings.Contains(p.Reason, "duplicate ACCESS_GROUP_ID") {
			hardSeen = true
		}
	}
	if !hardSeen {
		t.Fatal("Check did not report the hard duplicate-key problem")
	}
	// hard problem in the token file: soft problems are held back until the hard ones are fixed.
	f := envFS(baseEnv + "ACCESS_ADMIN_GROUP_ID=bad\n")
	f.content[TokenFile] = "short"
	ps := Check(f)
	if len(ps) != 1 || ps[0].Subject != TokenFile {
		t.Fatalf("order: %v", ps)
	}
	// soft only: the soft reason, not the missing-key reason.
	_, err := LoadPortalConfig(envFS(baseEnv + "ACCESS_ADMIN_GROUP_ID=bad\n"))
	if err == nil || strings.Contains(err.Error(), "is missing") {
		t.Fatalf("want soft reason, got %v", err)
	}
}

func TestLoadConfigRefuses(t *testing.T) {
	cases := map[string]func(f *fakeFS){
		"missing dir":     func(f *fakeFS) { delete(f.nodes, TokenDir) },
		"missing token":   func(f *fakeFS) { delete(f.nodes, TokenFile) },
		"missing env":     func(f *fakeFS) { delete(f.nodes, GroupEnvFile) },
		"symlink dir":     func(f *fakeFS) { f.nodes[TokenDir] = Info{Mode: fs.ModeSymlink | 0o777, GID: AccessGID} },
		"symlink token":   func(f *fakeFS) { f.nodes[TokenFile] = Info{Mode: fs.ModeSymlink | 0o640, GID: AccessGID} },
		"owner dir":       func(f *fakeFS) { f.nodes[TokenDir] = Info{Mode: fs.ModeDir | 0o750, UID: 1000, GID: AccessGID} },
		"owner token":     func(f *fakeFS) { f.nodes[TokenFile] = Info{Mode: 0o640, UID: 1000, GID: AccessGID} },
		"gid dir":         func(f *fakeFS) { f.nodes[TokenDir] = Info{Mode: fs.ModeDir | 0o750, GID: 0} },
		"gid file":        func(f *fakeFS) { f.nodes[GroupEnvFile] = Info{Mode: 0o640, GID: 100} },
		"loose dir 0755":  func(f *fakeFS) { f.nodes[TokenDir] = Info{Mode: fs.ModeDir | 0o755, GID: AccessGID} },
		"loose file 0644": func(f *fakeFS) { f.nodes[TokenFile] = Info{Mode: 0o644, GID: AccessGID} },
		"duplicate key": func(f *fakeFS) {
			f.content[GroupEnvFile] = "ACCESS_GROUP_ID=" + gid + "\nACCESS_GROUP_ID=" + gid + "\n"
		},
		"missing group key": func(f *fakeFS) {
			f.content[GroupEnvFile] = "ACCESS_ACCOUNT_ID=" + acct + "\n" + "FOO=" + sentinel + "\n"
		},
		"CR": func(f *fakeFS) {
			f.content[GroupEnvFile] = "ACCESS_ACCOUNT_ID=" + acct + "\r\nACCESS_GROUP_ID=" + gid + "\n"
		},
		"uppercase id": func(f *fakeFS) {
			f.content[GroupEnvFile] = "ACCESS_ACCOUNT_ID=" + strings.ToUpper(acct) + "\nACCESS_GROUP_ID=" + gid + "\n"
		},
		"uppercase uuid": func(f *fakeFS) {
			f.content[GroupEnvFile] = "ACCESS_ACCOUNT_ID=" + acct + "\nACCESS_GROUP_ID=" + strings.ToUpper("abcdef00-0000-0000-0000-000000000000") + "\n"
		},
		"quoted value": func(f *fakeFS) {
			f.content[GroupEnvFile] = "ACCESS_ACCOUNT_ID=\"" + acct + "\"\nACCESS_GROUP_ID=" + gid + "\n"
		},
		"empty token":      func(f *fakeFS) { f.content[TokenFile] = "\n" },
		"short token":      func(f *fakeFS) { f.content[TokenFile] = "short" },
		"long token":       func(f *fakeFS) { f.content[TokenFile] = strings.Repeat("a", 201) },
		"token two lines":  func(f *fakeFS) { f.content[TokenFile] = sentinel + "\n" + sentinel + "\n" },
		"token with space": func(f *fakeFS) { f.content[TokenFile] = sentinel + " x\n" },
		"token has CR":     func(f *fakeFS) { f.content[TokenFile] = sentinel + "\r\n" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			f := goodFS()
			mutate(f)
			_, err := LoadConfig(f)
			if err == nil {
				t.Fatal("want refusal")
			}
			if !strings.Contains(err.Error(), TokenDir) {
				t.Fatalf("error does not name the file: %v", err)
			}
			if !strings.Contains(err.Error(), "README") {
				t.Fatalf("no how-to hint: %v", err)
			}
			if strings.Contains(err.Error(), sentinel) || strings.Contains(err.Error(), acct) {
				t.Fatalf("error leaks a value: %v", err)
			}
		})
	}
}

func TestEnsureStateDirCreatesAndRepairs(t *testing.T) {
	f := goodFS()
	delete(f.nodes, StateDir)
	delete(f.nodes, AuditFile)
	delete(f.nodes, LockFile)
	if err := EnsureStateDir(f); err != nil {
		t.Fatal(err)
	}
	if ps := Check(f); len(ps) != 0 {
		t.Fatalf("Check after init: %v", ps)
	}
	for _, p := range []string{StateDir, AuditFile, LockFile} {
		var chowned, chmodded bool
		for _, c := range f.chowns {
			chowned = chowned || (c.path == p && c.uid == 0 && c.gid == 64325)
		}
		for _, c := range f.chmods {
			if c.path != p {
				continue
			}
			want := fs.FileMode(0o660)
			if p == StateDir {
				want = os.ModeSetgid | 0o770
			}
			chmodded = chmodded || c.mode == want
		}
		if !chowned || !chmodded {
			t.Fatalf("%s: chown 0:64325 = %v, chmod = %v", p, chowned, chmodded)
		}
	}
	// repair loose existing state
	f.nodes[StateDir] = Info{Mode: fs.ModeDir | 0o755, UID: 5, GID: 5}
	f.nodes[LockFile] = Info{Mode: 0o600, UID: 5, GID: 5}
	if err := EnsureStateDir(f); err != nil {
		t.Fatal(err)
	}
	if ps := Check(f); len(ps) != 0 {
		t.Fatalf("Check after repair: %v", ps)
	}
}

func TestEnsureStateDirRefuses(t *testing.T) {
	cases := map[string]func(f *fakeFS){
		"symlink state dir": func(f *fakeFS) { f.nodes[StateDir] = Info{Mode: fs.ModeSymlink | 0o777} },
		"non-dir state":     func(f *fakeFS) { f.nodes[StateDir] = Info{Mode: 0o600} },
		"symlink audit":     func(f *fakeFS) { f.nodes[AuditFile] = Info{Mode: fs.ModeSymlink | 0o777} },
		"dir as lock":       func(f *fakeFS) { f.nodes[LockFile] = Info{Mode: fs.ModeDir | 0o700} },
		"non-root":          func(f *fakeFS) { f.euid = 1000 },
		"group wrong gid":   func(f *fakeFS) { f.groups[GroupName] = Group{Name: GroupName, GID: 64399} },
		"group missing":     func(f *fakeFS) { delete(f.groups, GroupName) },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			f := goodFS()
			mutate(f)
			err := EnsureStateDir(f)
			if err == nil || !strings.Contains(err.Error(), ErrRefused.Error()) {
				t.Fatalf("want refusal, got %v", err)
			}
			if len(f.chowns)+len(f.chmods) != 0 && name != "symlink audit" && name != "dir as lock" {
				t.Fatalf("modified before refusing: %v %v", f.chowns, f.chmods)
			}
		})
	}
}

func TestCheckProblemClasses(t *testing.T) {
	cases := map[string]struct {
		mutate func(f *fakeFS)
		want   string
	}{
		"state dir missing":   {func(f *fakeFS) { delete(f.nodes, StateDir) }, "FAIL " + StateDir + ": missing; run init"},
		"state dir no setgid": {func(f *fakeFS) { f.nodes[StateDir] = Info{Mode: fs.ModeDir | 0o770, GID: AccessGID} }, "FAIL " + StateDir + ": mode is drwxrwx---"},
		"state dir loose":     {func(f *fakeFS) { f.nodes[StateDir] = Info{Mode: fs.ModeDir | fs.ModeSetgid | 0o777, GID: AccessGID} }, "FAIL " + StateDir + ": mode is"},
		"state dir gid":       {func(f *fakeFS) { f.nodes[StateDir] = Info{Mode: fs.ModeDir | fs.ModeSetgid | 0o770, GID: 0} }, "FAIL " + StateDir + ": gid is 0"},
		"token dir missing":   {func(f *fakeFS) { delete(f.nodes, TokenDir) }, "FAIL " + TokenDir + ": missing"},
		"token dir symlink":   {func(f *fakeFS) { f.nodes[TokenDir] = Info{Mode: fs.ModeSymlink | 0o777, GID: AccessGID} }, "FAIL " + TokenDir + ": is a symlink"},
		"env bad content":     {func(f *fakeFS) { f.content[GroupEnvFile] = "junk\n" }, "FAIL " + GroupEnvFile + ": ACCESS_ACCOUNT_ID is missing"},
		"env loose":           {func(f *fakeFS) { f.nodes[GroupEnvFile] = Info{Mode: 0o666, GID: AccessGID} }, "FAIL " + GroupEnvFile + ": mode is"},
		"lock loose":          {func(f *fakeFS) { f.nodes[LockFile] = Info{Mode: 0o666, GID: AccessGID} }, "FAIL " + LockFile + ": mode is"},
		"audit symlink":       {func(f *fakeFS) { f.nodes[AuditFile] = Info{Mode: fs.ModeSymlink | 0o660, GID: AccessGID} }, "FAIL " + AuditFile + ": is a symlink"},
		"audit missing":       {func(f *fakeFS) { delete(f.nodes, AuditFile) }, "FAIL " + AuditFile + ": missing; run init"},
		"audit loose":         {func(f *fakeFS) { f.nodes[AuditFile] = Info{Mode: 0o666, GID: AccessGID} }, "FAIL " + AuditFile + ": mode is"},
		"lock wrong gid":      {func(f *fakeFS) { f.nodes[LockFile] = Info{Mode: 0o660, GID: 0} }, "FAIL " + LockFile + ": gid is 0"},
		"audit not root":      {func(f *fakeFS) { f.nodes[AuditFile] = Info{Mode: 0o660, UID: 1000, GID: AccessGID} }, "FAIL " + AuditFile + ": owner uid is 1000"},
		"lock not root":       {func(f *fakeFS) { f.nodes[LockFile] = Info{Mode: 0o660, UID: 1000, GID: AccessGID} }, "FAIL " + LockFile + ": owner uid is 1000"},
		"token loose":         {func(f *fakeFS) { f.nodes[TokenFile] = Info{Mode: 0o644, GID: AccessGID} }, "FAIL " + TokenFile + ": mode is"},
		"group missing":       {func(f *fakeFS) { delete(f.groups, GroupName) }, "FAIL group " + GroupName + ": group is missing"},
		"group has members": {func(f *fakeFS) {
			f.groups[GroupName] = Group{Name: GroupName, GID: AccessGID, Members: []string{"bob"}}
		}, "has members"},
		"group primary":   {func(f *fakeFS) { f.primary = append(f.primary, AccessGID) }, "primary group"},
		"group wrong gid": {func(f *fakeFS) { f.groups[GroupName] = Group{Name: GroupName, GID: 64324} }, "want 64325"},
	}
	if ps := Check(goodFS()); len(ps) != 0 {
		t.Fatalf("good host has problems: %v", ps)
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			f := goodFS()
			c.mutate(f)
			ps := Check(f)
			if len(ps) == 0 {
				t.Fatal("no problem reported")
			}
			var found bool
			for _, p := range ps {
				if !strings.HasPrefix(p.String(), "FAIL ") || strings.Contains(p.String(), "\n") {
					t.Fatalf("bad line %q", p.String())
				}
				found = found || strings.Contains(p.String(), c.want)
			}
			if !found {
				t.Fatalf("no problem containing %q in %v", c.want, ps)
			}
		})
	}
}

func TestParseGroupAndPasswd(t *testing.T) {
	g, ok, err := parseGroup(strings.NewReader("root:x:0:\nbad\nplatform-access:x:64325:a, b\n"), GroupName)
	if err != nil || !ok || g.GID != 64325 || len(g.Members) != 2 {
		t.Fatalf("parseGroup = %+v %v %v", g, ok, err)
	}
	if _, ok, _ := parseGroup(strings.NewReader("root:x:0:\n"), GroupName); ok {
		t.Fatal("found absent group")
	}
	gids, err := parsePasswdGIDs(strings.NewReader("root:x:0:0:r:/root:/bin/sh\njunk\nu:x:1000:64325::/h:/bin/sh\n"))
	if err != nil || len(gids) != 2 || gids[1] != 64325 {
		t.Fatalf("parsePasswdGIDs = %v %v", gids, err)
	}
}

// rootlessFS runs the real OSFS under a temp Root, pretending to be root with the right group and skipping chown.
type rootlessFS struct{ OSFS }

func (rootlessFS) Geteuid() int                 { return 0 }
func (rootlessFS) Chown(string, int, int) error { return nil }
func (rootlessFS) LookupGroup(string) (Group, bool, error) {
	return Group{Name: GroupName, GID: AccessGID}, true, nil
}

func TestEnsureStateDirModesIgnoreUmask(t *testing.T) {
	// Not parallel: umask is process-wide.
	for _, um := range []int{0o077, 0o000} {
		root := t.TempDir()
		if err := os.MkdirAll(root+"/var/lib/platform", 0o755); err != nil {
			t.Fatal(err)
		}
		err := func() error {
			defer syscall.Umask(syscall.Umask(um))
			return EnsureStateDir(rootlessFS{OSFS{Root: root}})
		}()
		if err != nil {
			t.Fatal(err)
		}
		for p, want := range map[string]fs.FileMode{StateDir: fs.ModeDir | fs.ModeSetgid | 0o770, AuditFile: 0o660, LockFile: 0o660} {
			fi, err := os.Lstat(root + p)
			if err != nil {
				t.Fatal(err)
			}
			if got := fi.Mode() & typeAndPerms; got != want {
				t.Fatalf("umask %04o: %s mode %v, want %v", um, p, got, want)
			}
		}
	}
}

func TestOSFSChmodChownRefuseSymlink(t *testing.T) {
	root := t.TempDir()
	target := root + "/target"
	if err := os.WriteFile(target, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, root+"/link"); err != nil {
		t.Fatal(err)
	}
	o := OSFS{}
	if err := o.Chmod(root+"/link", 0o666); err == nil {
		t.Fatal("Chmod followed a symlink")
	}
	if err := o.Chown(root+"/link", os.Geteuid(), os.Getegid()); err == nil {
		t.Fatal("Chown followed a symlink")
	}
	if fi, _ := os.Stat(target); fi.Mode().Perm() != 0o600 {
		t.Fatalf("target mode changed to %v", fi.Mode().Perm())
	}
}

func TestOSFSReadFileCapsAndRefusesSymlink(t *testing.T) {
	root := t.TempDir()
	big := root + "/big"
	if err := os.WriteFile(big, []byte(strings.Repeat("a", MaxFileBytes+1)), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(big, root+"/link"); err != nil {
		t.Fatal(err)
	}
	exact := root + "/exact"
	if err := os.WriteFile(exact, []byte(strings.Repeat("a", MaxFileBytes)), 0o600); err != nil {
		t.Fatal(err)
	}
	o := OSFS{}
	if b, err := o.ReadFile(exact); err != nil || len(b) != MaxFileBytes {
		t.Fatalf("exact-cap file: len %d err %v", len(b), err)
	}
	if _, err := o.ReadFile(big); err == nil {
		t.Fatal("over-cap file read")
	}
	if _, err := o.ReadFile(root + "/link"); err == nil {
		t.Fatal("symlink followed")
	}
}
