// Package client is every subcommand except serve: build one command, post it
// to the daemon, print the answer, save the PNG if there is one.
package client

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"mime"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/faradey/tabshot/internal/daemon"
	"github.com/faradey/tabshot/internal/ocr"
)

type result struct {
	OK       bool     `json:"ok"`
	Error    string   `json:"error"`
	Note     string   `json:"note"`
	PNG      string   `json:"png"`
	Open     *bool    `json:"open"`
	Tabs     *int     `json:"tabs"`
	Allowed  []string `json:"allowed"`
	Files    int      `json:"files"`
	Via      string   `json:"via"`
	Copied   int      `json:"copied"`
	Viewport *struct {
		W   int     `json:"w"`
		H   int     `json:"h"`
		DPR float64 `json:"dpr"`
	} `json:"viewport"`
	Image *struct {
		W      int     `json:"w"`
		H      int     `json:"h"`
		Scale  float64 `json:"scale"`
		Origin struct {
			X int `json:"x"`
			Y int `json:"y"`
		} `json:"origin"`
	} `json:"image"`
}

// Token is `tabshot token [--copy]`.
func Token(args []string) int {
	fs := flag.NewFlagSet("token", flag.ContinueOnError)
	cp := fs.Bool("copy", false, "copy to the clipboard instead of printing (macOS pbcopy)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	t, err := daemon.ReadToken()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	if !*cp {
		fmt.Println(t)
		return 0
	}
	if runtime.GOOS != "darwin" {
		fmt.Fprintln(os.Stderr, "--copy uses pbcopy and needs macOS")
		return 1
	}
	c := exec.Command("pbcopy")
	c.Stdin = strings.NewReader(t)
	if err := c.Run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	fmt.Println("token copied to the clipboard — paste it into the extension's options")
	return 0
}

// caller says which session of a coding agent sent the command, so the
// extension keeps one recording per caller. Several Claude sessions drive
// tabshot at once on this machine, and one shared recording interleaved them:
// a test session of six commands came back with eight, two of them another
// session's clicks on another site (2026-10-15). Each Bash call is a fresh
// shell, so the stable thing is the agent process above it — found by walking
// up the parents until one is named "claude". TABSHOT_CALLER overrides; with
// neither, the grandparent pid stands in.
func caller() string {
	if v := strings.TrimSpace(os.Getenv("TABSHOT_CALLER")); v != "" {
		return v
	}
	pid := os.Getppid()
	first := 0
	for i := 0; i < 8 && pid > 1; i++ {
		out, err := exec.Command("ps", "-o", "ppid=,comm=", "-p", strconv.Itoa(pid)).Output()
		if err != nil {
			break
		}
		f := strings.Fields(strings.TrimSpace(string(out)))
		if len(f) < 2 {
			break
		}
		comm := filepath.Base(strings.Join(f[1:], " "))
		if comm == "claude" {
			return "claude:" + strconv.Itoa(pid)
		}
		parent, err := strconv.Atoi(f[0])
		if err != nil {
			break
		}
		if i == 0 {
			first = parent
		}
		pid = parent
	}
	if first > 1 {
		return "pid:" + strconv.Itoa(first)
	}
	return "pid:" + strconv.Itoa(os.Getppid())
}

// Session is `tabshot session start [NAME]` and `tabshot session stop`. Every
// command is recorded by the extension anyway; start names a session (and
// begins a new one), stop closes the current one. The recordings stay in the
// browser and are watched on the extension's sessions page.
func Session(args []string) int {
	fs := flag.NewFlagSet("session", flag.ContinueOnError)
	port := fs.Int("port", daemon.DefaultPort, "daemon port")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	pos := fs.Args()
	if len(pos) == 0 || (pos[0] != "start" && pos[0] != "stop") {
		fmt.Fprintln(os.Stderr, "usage: tabshot session start [NAME] | tabshot session stop")
		return 2
	}
	body := map[string]any{"action": "session", "op": pos[0], "timeout": 30}
	if pos[0] == "start" && len(pos) > 1 {
		body["name"] = strings.Join(pos[1:], " ")
	}
	res, err := post(*port, body, 35*time.Second)
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		return 1
	}
	if !res.OK {
		fmt.Fprintln(os.Stderr, "error:", res.Error)
		return 1
	}
	fmt.Println("ok —", res.Note)
	return 0
}

// Reload is `tabshot reload`: the extension answers, then reloads itself and
// so picks up its code from disk, without a visit to chrome://extensions. It
// needs a live extension — one stuck mid-command never sees the request.
func Reload(args []string) int {
	fs := flag.NewFlagSet("reload", flag.ContinueOnError)
	port := fs.Int("port", daemon.DefaultPort, "daemon port")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	res, err := post(*port, map[string]any{"action": "reload", "timeout": 30}, 35*time.Second)
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		return 1
	}
	if !res.OK {
		fmt.Fprintln(os.Stderr, "error:", res.Error)
		return 1
	}
	fmt.Println("ok —", res.Note)
	return 0
}

// Run is every tab command.
func Run(cmd string, args []string) int {
	fs := flag.NewFlagSet(cmd, flag.ContinueOnError)
	domain := fs.String("domain", "", "domain whose tab to act on (required)")
	port := fs.Int("port", daemon.DefaultPort, "daemon port")
	timeout := fs.Float64("timeout", 60, "seconds to wait for the extension")
	out := fs.String("out", "", "shot: file to write (default tabshot-<time>.png)")
	shot := fs.String("shot", "", "take a screenshot after the action and write it here")
	zoom := fs.String("zoom", "", "shot: X,Y,W,H region of the viewport, saved at device resolution up to 1000 px on the longer side (--full: no cap)")
	width := fs.Int("width", 800, "downscale the screenshot to this width; 0 or --full keeps the viewport size")
	full := fs.Bool("full", false, "screenshot at viewport size (for pictures that will be published)")
	at := fs.String("at", "", "type/scroll/upload/copy: X,Y point to act at")
	replace := fs.Bool("replace", false, "type: replace the field's whole content instead of inserting at the caret")
	noCommit := fs.Bool("no-commit", false, "type: insert only, without the change/blur that follows — for a search field that clears on blur")
	pageURL := fs.String("url", "", "open: the page to bring up, on an allow-listed domain")
	text := fs.Bool("text", false, "shot, or an action with --shot: also print the text read from the saved picture, each line with its middle in viewport CSS pixels")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	pos := fs.Args()
	if *text && cmd != "shot" && *shot == "" {
		fmt.Fprintln(os.Stderr, "--text reads the screenshot: use it with shot, or with --shot F on an action")
		return 2
	}

	body := map[string]any{"action": cmd, "timeout": *timeout}
	if cmd == "open" {
		// The domain is the URL's own host: the extension checks that one
		// against its allow list, so a --domain that disagreed with the URL
		// could only be a way to confuse that check.
		u, err := url.Parse(*pageURL)
		if *pageURL == "" || err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
			fmt.Fprintln(os.Stderr, "open needs --url with an http(s) address")
			return 2
		}
		if *domain != "" && !strings.EqualFold(*domain, u.Hostname()) && !strings.HasSuffix(strings.ToLower(u.Hostname()), "."+strings.ToLower(*domain)) {
			fmt.Fprintf(os.Stderr, "--domain %s does not match the URL's host %s\n", *domain, u.Hostname())
			return 2
		}
		body["url"] = u.String()
		*domain = u.Hostname()
	}
	if *domain != "" {
		body["domain"] = *domain
	} else if cmd != "status" {
		fmt.Fprintln(os.Stderr, "--domain is required")
		return 2
	}

	need := func(n int) bool {
		if len(pos) != n {
			fmt.Fprintf(os.Stderr, "%s takes %d positional argument(s), got %d\n", cmd, n, len(pos))
			return false
		}
		return true
	}
	pt := func(s string) (int, int, bool) {
		xy := strings.Split(s, ",")
		if len(xy) != 2 {
			fmt.Fprintf(os.Stderr, "expected X,Y, got %q\n", s)
			return 0, 0, false
		}
		x, e1 := strconv.Atoi(strings.TrimSpace(xy[0]))
		y, e2 := strconv.Atoi(strings.TrimSpace(xy[1]))
		if e1 != nil || e2 != nil {
			fmt.Fprintf(os.Stderr, "expected integer X,Y, got %q\n", s)
			return 0, 0, false
		}
		return x, y, true
	}
	ints := func(ss ...string) ([]int, bool) {
		r := make([]int, len(ss))
		for i, s := range ss {
			n, err := strconv.Atoi(s)
			if err != nil {
				fmt.Fprintf(os.Stderr, "expected an integer, got %q\n", s)
				return nil, false
			}
			r[i] = n
		}
		return r, true
	}

	switch cmd {
	case "status", "refresh", "open":
		if !need(0) {
			return 2
		}
	case "copy":
		if !need(0) {
			return 2
		}
		if *at == "" {
			fmt.Fprintln(os.Stderr, "copy needs --at X,Y: the field whose value goes to the clipboard")
			return 2
		}
	case "shot":
		if !need(0) {
			return 2
		}
		if *zoom != "" {
			f := strings.Split(*zoom, ",")
			if len(f) != 4 {
				fmt.Fprintln(os.Stderr, "--zoom wants X,Y,W,H")
				return 2
			}
			v, ok := ints(f...)
			if !ok {
				return 2
			}
			body["zoom"] = map[string]int{"x": v[0], "y": v[1], "w": v[2], "h": v[3]}
		}
	case "click":
		if !need(2) {
			return 2
		}
		v, ok := ints(pos...)
		if !ok {
			return 2
		}
		body["x"], body["y"] = v[0], v[1]
	case "type":
		if !need(1) {
			return 2
		}
		body["text"] = pos[0]
		if *replace {
			body["replace"] = true
		}
		if *noCommit {
			body["noCommit"] = true
		}
	case "key":
		if !need(1) {
			return 2
		}
		body["key"] = pos[0]
	case "scroll":
		if !need(2) {
			return 2
		}
		v, ok := ints(pos...)
		if !ok {
			return 2
		}
		body["dx"], body["dy"] = v[0], v[1]
	case "resize":
		if !need(2) {
			return 2
		}
		v, ok := ints(pos...)
		if !ok {
			return 2
		}
		body["w"], body["h"] = v[0], v[1]
	case "upload":
		if len(pos) == 0 {
			fmt.Fprintln(os.Stderr, "upload takes one or more files")
			return 2
		}
		if *at == "" {
			fmt.Fprintln(os.Stderr, "upload needs --at X,Y: the file field or drop zone to hand the files to")
			return 2
		}
		files, err := readUploads(pos)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 2
		}
		body["files"] = files
	}
	if *at != "" {
		x, y, ok := pt(*at)
		if !ok {
			return 2
		}
		body["x"], body["y"] = x, y
	}
	if *shot != "" {
		body["shot"] = true
	}
	if *width > 0 && !*full {
		body["width"] = *width
	}

	res, err := post(*port, body, time.Duration(*timeout*float64(time.Second))+5*time.Second)
	if err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		return 1
	}
	if !res.OK {
		if res.Error == "" {
			res.Error = "extension answered without a reason"
		}
		fmt.Fprintln(os.Stderr, "error:", res.Error)
		return 1
	}

	switch cmd {
	case "status":
		if res.Open != nil {
			n := 0
			if res.Tabs != nil {
				n = *res.Tabs
			}
			if *res.Open {
				fmt.Printf("tab for %s: open (%d)\n", *domain, n)
			} else {
				fmt.Printf("tab for %s: not open\n", *domain)
			}
		} else {
			fmt.Println("extension: connected")
			if len(res.Allowed) > 0 {
				fmt.Println("allowed:", strings.Join(res.Allowed, " "))
			} else {
				fmt.Println("allowed: (none — add domains in the extension's options)")
			}
			fmt.Println(engineLine())
		}
	case "upload":
		fmt.Printf("ok — %d file(s) handed over via %s\n", res.Files, res.Via)
	case "copy":
		fmt.Printf("ok — %d character(s) copied to the clipboard\n", res.Copied)
	default:
		fmt.Println("ok")
	}
	if res.Note != "" {
		fmt.Println("note:", res.Note)
	}

	if res.PNG != "" {
		file := *shot
		if cmd == "shot" {
			file = *out
			if file == "" {
				file = "tabshot-" + time.Now().Format("150405") + ".png"
			}
		}
		raw, err := base64.StdEncoding.DecodeString(res.PNG)
		if err != nil {
			fmt.Fprintln(os.Stderr, "error: bad png from extension:", err)
			return 1
		}
		if err := os.WriteFile(file, raw, 0o644); err != nil {
			fmt.Fprintln(os.Stderr, "error:", err)
			return 1
		}
		line := fmt.Sprintf("saved %s", file)
		if res.Image != nil {
			line += fmt.Sprintf(" %dx%d", res.Image.W, res.Image.H)
			switch {
			case res.Image.Scale < 1:
				line += fmt.Sprintf(" — downscaled: viewport X = imageX/%.4g, Y = imageY/%.4g", res.Image.Scale, res.Image.Scale)
			case res.Image.Scale != 1 || res.Image.Origin.X != 0 || res.Image.Origin.Y != 0:
				// a large zoom is now saved at 1x, so the origin alone can mark it
				line += fmt.Sprintf(" — zoom of %d,%d at %gx: viewport X = %d + imageX/%g, Y = %d + imageY/%g",
					res.Image.Origin.X, res.Image.Origin.Y, res.Image.Scale,
					res.Image.Origin.X, res.Image.Scale, res.Image.Origin.Y, res.Image.Scale)
			}
		}
		if res.Viewport != nil {
			line += fmt.Sprintf("; viewport %dx%d dpr %g", res.Viewport.W, res.Viewport.H, res.Viewport.DPR)
		}
		fmt.Println(line)
		if *text {
			scale, ox, oy := 1.0, 0, 0
			if res.Image != nil && res.Image.Scale > 0 {
				scale, ox, oy = res.Image.Scale, res.Image.Origin.X, res.Image.Origin.Y
			}
			printText(file, scale, ox, oy, "viewport CSS px")
		}
	} else if *text {
		// The action went through; only the picture is missing. Exit 0 all the
		// same, so that a caller does not repeat a click that happened.
		fmt.Println("text: none — no screenshot came back to read")
	} else if res.Viewport != nil && cmd == "resize" {
		fmt.Printf("viewport %dx%d dpr %g\n", res.Viewport.W, res.Viewport.H, res.Viewport.DPR)
	}
	return 0
}

// engineLine is the status line about reading text, so that a caller learns
// before its first --text whether this machine can.
func engineLine() string {
	e, err := ocr.Detect()
	if err != nil {
		return "text: unavailable — " + err.Error()
	}
	desc, err := e.Probe()
	if err != nil {
		return "text: unavailable — " + err.Error()
	}
	return "text: " + desc + " (--text on shot)"
}

// printText reads the saved picture and prints one line per line of text: its
// middle mapped back through the picture's scale and origin, then the text.
// No engine, or a failure, is a line saying so — never an empty list, which a
// caller would take for a page without text.
func printText(file string, scale float64, ox, oy int, unit string) bool {
	e, err := ocr.Detect()
	if err != nil {
		fmt.Println("text: unavailable — " + err.Error())
		return false
	}
	lines, err := e.Read(file)
	if err != nil {
		fmt.Printf("text: unavailable — %v\n", err)
		return false
	}
	if len(lines) == 0 {
		fmt.Printf("text (%s): no text found in the picture\n", e.Desc)
		return true
	}
	// Only the middle of each box: it is the point to click, and two numbers
	// fewer per line. With the whole box, a GitHub repository page came to
	// 2615 characters, more tokens than the 800×585 picture it was read from
	// (2026-12-22).
	fmt.Printf("text (%s; X,Y = middle of the line in %s, a point to click; OCR misreads, the picture is the truth):\n", e.Desc, unit)
	for _, l := range lines {
		v := l.Map(scale, ox, oy)
		fmt.Printf("%d,%d\t%s\n", v.X+v.W/2, v.Y+v.H/2, v.Text)
	}
	return true
}

// Text is `tabshot text [FILE.png]`: with no file, which engine this machine
// has (or why none); with one, the text of that picture, points in its pixels.
// Needs neither the daemon nor the extension.
func Text(args []string) int {
	fs := flag.NewFlagSet("text", flag.ContinueOnError)
	if err := fs.Parse(args); err != nil {
		return 2
	}
	switch len(fs.Args()) {
	case 0:
		line := engineLine()
		fmt.Println(line)
		if strings.HasPrefix(line, "text: unavailable") {
			return 1
		}
		return 0
	case 1:
		file := fs.Arg(0)
		if _, err := os.Stat(file); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		if !printText(file, 1, 0, 0, "image px") {
			return 1
		}
		return 0
	default:
		fmt.Fprintln(os.Stderr, "usage: tabshot text [FILE.png]")
		return 2
	}
}

// MaxUpload caps the files of one upload together. The daemon takes a command
// of up to 64 MB and base64 grows the bytes by a third, so this leaves room.
const MaxUpload = 40 << 20

type upload struct {
	Name string `json:"name"`
	Type string `json:"type"`
	Data string `json:"data"`
}

// readUploads reads the files named on the command line. Only these paths are
// read: nothing on the page can ask for a file, the caller names every one.
func readUploads(paths []string) ([]upload, error) {
	var out []upload
	total := 0
	for _, p := range paths {
		st, err := os.Stat(p)
		if err != nil {
			return nil, err
		}
		if !st.Mode().IsRegular() {
			return nil, fmt.Errorf("%s is not a regular file", p)
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return nil, err
		}
		total += len(raw)
		if total > MaxUpload {
			return nil, fmt.Errorf("files over %d MB together — upload them in smaller groups", MaxUpload>>20)
		}
		typ := mime.TypeByExtension(strings.ToLower(filepath.Ext(p)))
		if typ == "" {
			typ = http.DetectContentType(raw)
		}
		if i := strings.Index(typ, ";"); i >= 0 {
			typ = strings.TrimSpace(typ[:i])
		}
		out = append(out, upload{Name: filepath.Base(p), Type: typ, Data: base64.StdEncoding.EncodeToString(raw)})
	}
	return out, nil
}

func post(port int, body map[string]any, wait time.Duration) (*result, error) {
	token, err := daemon.ReadToken()
	if err != nil {
		return nil, err
	}
	if _, ok := body["caller"]; !ok {
		body["caller"] = caller()
	}
	enc, _ := json.Marshal(body)
	req, _ := http.NewRequest("POST", fmt.Sprintf("http://127.0.0.1:%d/cmd", port), bytes.NewReader(enc))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Tabshot-Token", token)
	c := &http.Client{Timeout: wait}
	resp, err := c.Do(req)
	if err != nil {
		return nil, fmt.Errorf("daemon not reachable on 127.0.0.1:%d — is `tabshot serve` running? (%v)", port, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		var b bytes.Buffer
		b.ReadFrom(resp.Body)
		return nil, fmt.Errorf("daemon answered %s: %s", resp.Status, strings.TrimSpace(b.String()))
	}
	var r result
	if err := json.NewDecoder(resp.Body).Decode(&r); err != nil {
		return nil, fmt.Errorf("unreadable answer from daemon: %v", err)
	}
	return &r, nil
}
