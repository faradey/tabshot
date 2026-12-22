// Package ocr reads the text out of a screenshot tabshot has already saved.
//
// It works on the PNG on this machine, after the extension's answer: the
// extension still returns pixels only, and what is read here is what anyone
// looking at the picture would read. The point is precision for the caller:
// exact characters in codes and numbers, and a point to click per line. It
// is not cheaper than the picture on a dense page (2026-12-22, see README).
//
// Three engines, all outside the Go binary (it stays stdlib-only):
//
//   - macOS: Apple's Vision framework through `osascript -l JavaScript`.
//     Shipped with the OS, nothing to install.
//   - Windows: Windows.Media.Ocr through Windows PowerShell 5.1. Shipped with
//     Windows 10 and 11; reads the languages installed with their OCR part.
//   - anywhere: the `tesseract` command, if installed.
//
// With none, the caller is told so and why, never handed an empty list that
// would read as "no text on the page".
package ocr

import (
	"bufio"
	"bytes"
	"context"
	_ "embed"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

//go:embed vision.js
var visionJS string

//go:embed winocr.ps1
var winocrPS1 string

// Line is one line of recognised text; the box is in pixels of the image.
type Line struct {
	X, Y, W, H int
	Text       string
}

// Map takes a box from picture pixels back to the viewport, the way tabshot
// states it for every saved picture: viewport = origin + image / scale. A
// downscaled shot has scale < 1, a zoom scale ≥ 1 and an origin.
func (l Line) Map(scale float64, ox, oy int) Line {
	if scale <= 0 {
		scale = 1
	}
	f := func(v int) int { return round(float64(v) / scale) }
	return Line{X: ox + f(l.X), Y: oy + f(l.Y), W: f(l.W), H: f(l.H), Text: l.Text}
}

// Engine names the text reader this machine has.
type Engine struct {
	Name string // "vision", "windows" or "tesseract"
	Desc string // for people: "macOS Vision", "tesseract 5.5.1 (eng+rus)"
	path string
	langs string
}

// Timeout bounds one recognition. The first Vision call after a boot took 69 s
// on an M-series Mac (2026-12-22; later calls 0.5 s on the same 800×500 frame),
// so the bound is generous rather than tight.
var Timeout = 120 * time.Second

// Install says what to do when there is no engine, per OS.
func Install() string {
	switch runtime.GOOS {
	case "darwin":
		return "macOS Vision should be there; is osascript on PATH? Or: brew install tesseract"
	case "windows":
		return "Windows OCR needs powershell.exe (Windows PowerShell 5.1) on PATH; or install tesseract (https://github.com/UB-Mannheim/tesseract/wiki) and put it on PATH"
	default:
		return "install tesseract: apt install tesseract-ocr (Debian/Ubuntu), dnf install tesseract (Fedora)"
	}
}

// Detect finds the engine to use: the one the OS ships first, then
// tesseract. TABSHOT_OCR=vision|windows|tesseract|off picks one (off: report
// none — for checking what a caller sees on a machine without one). The
// error says why there is none and how to get one. Detect only looks for the
// programs; Probe runs the engine.
func Detect() (*Engine, error) {
	want := strings.ToLower(strings.TrimSpace(os.Getenv("TABSHOT_OCR")))
	finders := map[string]func() (*Engine, error){"vision": vision, "windows": winocr, "tesseract": tesseract}
	switch {
	case want == "off":
		return nil, errors.New("switched off by TABSHOT_OCR=off")
	case want != "":
		f, ok := finders[want]
		if !ok {
			return nil, fmt.Errorf("TABSHOT_OCR=%s is not one of vision, windows, tesseract, off", want)
		}
		return f()
	}
	order := []string{"tesseract"}
	switch runtime.GOOS {
	case "darwin":
		order = []string{"vision", "tesseract"}
	case "windows":
		order = []string{"windows", "tesseract"}
	}
	var whyNot []string
	for _, name := range order {
		e, err := finders[name]()
		if err == nil {
			return e, nil
		}
		whyNot = append(whyNot, err.Error())
	}
	return nil, fmt.Errorf("%s — %s", strings.Join(whyNot, "; "), Install())
}

// Probe runs the engine once without a picture, for the status line: Windows
// OCR then names the languages it reads, or says that none is installed.
// Vision and tesseract were already asked enough by Detect.
func (e *Engine) Probe() (string, error) {
	if e.Name != "windows" {
		return e.Desc, nil
	}
	out, err := e.runPS("")
	if err != nil {
		return "", err
	}
	for _, l := range strings.Split(out, "\n") {
		if strings.HasPrefix(l, "#langs ") {
			return e.Desc + " (" + strings.TrimSpace(strings.TrimPrefix(l, "#langs ")) + ")", nil
		}
	}
	return e.Desc, nil
}

func winocr() (*Engine, error) {
	if runtime.GOOS != "windows" {
		return nil, errors.New("Windows OCR exists on Windows only")
	}
	// powershell.exe, not pwsh: only Windows PowerShell 5.1 loads WinRT types
	// by name. It ships with every Windows 10/11.
	p, err := exec.LookPath("powershell.exe")
	if err != nil {
		return nil, errors.New("powershell.exe not found")
	}
	return &Engine{Name: "windows", Desc: "Windows OCR", path: p}, nil
}

// runPS runs the embedded script, reading file when one is given. The script
// goes into a temporary .ps1: `-Command -` (script on stdin) ran it without an
// error and without a single line of output on Windows 11 (2026-12-22) — it
// reads stdin statement by statement and lost the multi-line blocks.
func (e *Engine) runPS(file string) (string, error) {
	tmp, err := os.CreateTemp("", "tabshot-ocr-*.ps1")
	if err != nil {
		return "", err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.WriteString(winocrPS1)
	tmp.Close()
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), Timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, e.path, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", tmp.Name())
	cmd.Env = append(os.Environ(), "TABSHOT_OCR_FILE="+file)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return "", fmt.Errorf("Windows OCR took over %s", Timeout)
	}
	if err != nil {
		return "", fmt.Errorf("Windows OCR failed: %s", firstLine(stderr.String(), err))
	}
	return string(out), nil
}

func vision() (*Engine, error) {
	if runtime.GOOS != "darwin" {
		return nil, errors.New("macOS Vision exists on macOS only")
	}
	p, err := exec.LookPath("osascript")
	if err != nil {
		return nil, errors.New("osascript not found")
	}
	return &Engine{Name: "vision", Desc: "macOS Vision", path: p}, nil
}

func tesseract() (*Engine, error) {
	p, err := exec.LookPath("tesseract")
	if err != nil {
		return nil, errors.New("tesseract not installed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, p, "--list-langs").CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("tesseract --list-langs failed: %v", err)
	}
	var langs []string
	for _, l := range strings.Split(string(out), "\n") {
		l = strings.TrimSpace(l)
		// the first line is "List of available languages in ...";
		// osd is script detection and equ maths, not languages to read in
		if l == "" || strings.Contains(l, " ") || l == "osd" || l == "equ" {
			continue
		}
		langs = append(langs, l)
	}
	if len(langs) == 0 {
		return nil, errors.New("tesseract has no language data installed")
	}
	sort.SliceStable(langs, func(i, j int) bool { return langs[i] == "eng" && langs[j] != "eng" })
	desc := "tesseract"
	if v, err := exec.CommandContext(ctx, p, "--version").CombinedOutput(); err == nil {
		if f := strings.Fields(string(v)); len(f) > 1 {
			desc += " " + strings.TrimPrefix(f[1], "v")
		}
	}
	l := strings.Join(langs, "+")
	return &Engine{Name: "tesseract", Desc: desc + " (" + l + ")", path: p, langs: l}, nil
}

// Read recognises the text in a PNG file. Lines come top to bottom, then left
// to right.
func (e *Engine) Read(file string) ([]Line, error) {
	var lines []Line
	var err error
	switch e.Name {
	case "vision":
		lines, err = e.vision(file)
	case "windows":
		lines, err = e.windows(file)
	default:
		lines, err = e.tesseract(file)
	}
	if err != nil {
		return nil, err
	}
	return reading(lines), nil
}

// reading puts lines in reading order: rows top to bottom, each left to
// right. A row is the lines whose vertical middles lie within half a line of
// the row's first one. A pairwise "same row" comparison is not transitive and
// left a sidebar's "O stars" (y 387) after "3 days ago" (y 396) on a GitHub
// page (2026-12-22), hence the grouping.
func reading(lines []Line) []Line {
	mid := func(l Line) int { return l.Y + l.H/2 }
	sort.SliceStable(lines, func(i, j int) bool { return mid(lines[i]) < mid(lines[j]) })
	out := make([]Line, 0, len(lines))
	for i := 0; i < len(lines); {
		j := i + 1
		for j < len(lines) && mid(lines[j])-mid(lines[i]) <= max(lines[i].H/2, 1) {
			j++
		}
		row := lines[i:j]
		sort.SliceStable(row, func(a, b int) bool { return row[a].X < row[b].X })
		out = append(out, row...)
		i = j
	}
	return out
}

func (e *Engine) vision(file string) ([]Line, error) {
	f, err := os.Open(file)
	if err != nil {
		return nil, err
	}
	cfg, err := png.DecodeConfig(f)
	f.Close()
	if err != nil {
		return nil, fmt.Errorf("not a PNG: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), Timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, e.path, "-l", "JavaScript", "-", file)
	cmd.Stdin = strings.NewReader(visionJS)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return nil, fmt.Errorf("macOS Vision took over %s", Timeout)
	}
	if err != nil {
		return nil, fmt.Errorf("macOS Vision failed: %s", firstLine(stderr.String(), err))
	}
	var lines []Line
	sc := bufio.NewScanner(bytes.NewReader(out))
	sc.Buffer(make([]byte, 64*1024), 1<<20)
	for sc.Scan() {
		f := strings.SplitN(sc.Text(), "\t", 5)
		if len(f) != 5 || strings.TrimSpace(f[4]) == "" {
			continue
		}
		var v [4]float64
		ok := true
		for i := 0; i < 4; i++ {
			if v[i], err = strconv.ParseFloat(f[i], 64); err != nil {
				ok = false
			}
		}
		if !ok {
			continue
		}
		w, h := float64(cfg.Width), float64(cfg.Height)
		lines = append(lines, Line{
			X: round(v[0] * w), Y: round(v[1] * h), W: round(v[2] * w), H: round(v[3] * h),
			Text: strings.TrimSpace(f[4]),
		})
	}
	return lines, nil
}

// enlarged hands tesseract and Windows OCR a copy at twice the size when the
// picture is narrower than below; k is the factor to divide their boxes by.
// On the default 800 px frame tesseract misread every third line
// ("adnin.exanple.com", "ofthese", "itis") and Windows OCR misread "47831"
// as "47B 31" and "DOM" as "00M"; at twice the size both read near clean
// (2026-12-22). Windows gets 2000 for tesseract, 1000 for itself: a 1280 px
// frame it read whole at its own size lost "Remove" when doubled. Vision
// needed no such help.
func enlarged(file string, below int) (input string, k int, done func(), err error) {
	f, err := os.Open(file)
	if err != nil {
		return "", 0, nil, err
	}
	img, err := png.Decode(f)
	f.Close()
	if err != nil {
		return "", 0, nil, fmt.Errorf("not a PNG: %v", err)
	}
	if img.Bounds().Dx() >= below {
		return file, 1, func() {}, nil
	}
	tmp, err := os.CreateTemp("", "tabshot-ocr-*.png")
	if err != nil {
		return "", 0, nil, err
	}
	done = func() { os.Remove(tmp.Name()) }
	err = png.Encode(tmp, upscale(img, 2))
	tmp.Close()
	if err != nil {
		done()
		return "", 0, nil, err
	}
	return tmp.Name(), 2, done, nil
}

func (e *Engine) windows(file string) ([]Line, error) {
	input, k, done, err := enlarged(file, 1000)
	if err != nil {
		return nil, err
	}
	defer done()
	out, err := e.runPS(input)
	if err != nil {
		return nil, err
	}
	return parseWin([]byte(out), k), nil
}

// parseWin reads the script's "x y w h text" lines (tab-separated, pixels of
// the picture it was given) and divides by k. The "#langs" line is skipped.
func parseWin(out []byte, k int) []Line {
	var lines []Line
	for _, row := range strings.Split(string(out), "\n") {
		f := strings.SplitN(strings.TrimRight(row, "\r"), "\t", 5)
		if len(f) != 5 || strings.TrimSpace(f[4]) == "" {
			continue
		}
		var n [4]int
		ok := true
		for i := range n {
			v, err := strconv.Atoi(f[i])
			if err != nil {
				ok = false
			}
			n[i] = v
		}
		if !ok {
			continue
		}
		lines = append(lines, Line{X: n[0] / k, Y: n[1] / k, W: n[2] / k, H: n[3] / k, Text: strings.TrimSpace(f[4])})
	}
	return lines
}

func (e *Engine) tesseract(file string) ([]Line, error) {
	input, k, done, err := enlarged(file, 2000)
	if err != nil {
		return nil, err
	}
	defer done()
	ctx, cancel := context.WithTimeout(context.Background(), Timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, e.path, input, "stdout", "-l", e.langs, "tsv")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return nil, fmt.Errorf("tesseract took over %s", Timeout)
	}
	if err != nil {
		return nil, fmt.Errorf("tesseract failed: %s", firstLine(stderr.String(), err))
	}
	return parseTSV(out, k), nil
}

// parseTSV joins tesseract's words into its lines. Columns: level page_num
// block_num par_num line_num word_num left top width height conf text; words
// are level 5. Boxes are divided by k, the upscale factor.
//
// A tesseract "line" runs across a whole row of a form: a field's value and
// the button beside it came back as one 459 px box, "admin.example.com Add",
// whose middle is on neither (2026-12-22). So a gap wider than twice the word
// height starts a new line, as Vision does by itself.
func parseTSV(out []byte, k int) []Line {
	type acc struct {
		x0, y0, x1, y1 int
		words          []string
	}
	var order []string
	byKey := map[string]*acc{}
	seg := map[string]int{}
	for i, row := range strings.Split(string(out), "\n") {
		f := strings.Split(strings.TrimRight(row, "\r"), "\t")
		if i == 0 || len(f) < 12 || f[0] != "5" {
			continue
		}
		word := strings.TrimSpace(f[11])
		if word == "" {
			continue
		}
		n := make([]int, 4)
		bad := false
		for j := range n {
			v, err := strconv.Atoi(f[6+j])
			if err != nil {
				bad = true
			}
			n[j] = v
		}
		if bad {
			continue
		}
		line := f[1] + "." + f[2] + "." + f[3] + "." + f[4]
		key := line + "." + strconv.Itoa(seg[line])
		if a := byKey[key]; a != nil && n[0]-a.x1 > 2*n[3] {
			seg[line]++
			key = line + "." + strconv.Itoa(seg[line])
		}
		a := byKey[key]
		if a == nil {
			a = &acc{x0: n[0], y0: n[1], x1: n[0] + n[2], y1: n[1] + n[3]}
			byKey[key] = a
			order = append(order, key)
		}
		a.x0, a.y0 = min(a.x0, n[0]), min(a.y0, n[1])
		a.x1, a.y1 = max(a.x1, n[0]+n[2]), max(a.y1, n[1]+n[3])
		a.words = append(a.words, word)
	}
	lines := make([]Line, 0, len(order))
	for _, key := range order {
		a := byKey[key]
		lines = append(lines, Line{
			X: a.x0 / k, Y: a.y0 / k, W: (a.x1 - a.x0) / k, H: (a.y1 - a.y0) / k,
			Text: strings.Join(a.words, " "),
		})
	}
	return lines
}

// upscale enlarges by an integer factor with bilinear filtering. Nearest
// neighbour keeps the jagged edges that make tesseract misread; the standard
// library has no resampler, and x/image would be the module's first
// dependency.
func upscale(src image.Image, k int) image.Image {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	dst := image.NewRGBA(image.Rect(0, 0, w*k, h*k))
	at := func(x, y int) (float64, float64, float64) {
		if x >= w {
			x = w - 1
		}
		if y >= h {
			y = h - 1
		}
		r, g, bl, _ := src.At(b.Min.X+x, b.Min.Y+y).RGBA()
		return float64(r >> 8), float64(g >> 8), float64(bl >> 8)
	}
	for y := 0; y < h*k; y++ {
		sy := (float64(y)+0.5)/float64(k) - 0.5
		if sy < 0 {
			sy = 0
		}
		y0 := int(sy)
		fy := sy - float64(y0)
		for x := 0; x < w*k; x++ {
			sx := (float64(x)+0.5)/float64(k) - 0.5
			if sx < 0 {
				sx = 0
			}
			x0 := int(sx)
			fx := sx - float64(x0)
			r00, g00, b00 := at(x0, y0)
			r10, g10, b10 := at(x0+1, y0)
			r01, g01, b01 := at(x0, y0+1)
			r11, g11, b11 := at(x0+1, y0+1)
			mix := func(a, b, c, d float64) uint8 {
				top := a + (b-a)*fx
				bot := c + (d-c)*fx
				return uint8(top + (bot-top)*fy + 0.5)
			}
			dst.SetRGBA(x, y, color.RGBA{mix(r00, r10, r01, r11), mix(g00, g10, g01, g11), mix(b00, b10, b01, b11), 255})
		}
	}
	return dst
}

func round(f float64) int { return int(f + 0.5) }

func firstLine(s string, err error) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return err.Error()
	}
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	return s
}
