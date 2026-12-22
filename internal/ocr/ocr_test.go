package ocr

import "testing"

// A row of a form as tesseract reports it from a 2× upscaled picture: the
// field's value, then, far to the right, the button. Both are one tesseract
// line; they must come back as two boxes, each in the original picture's
// pixels.
func TestParseTSVSplitsARowAtAWideGap(t *testing.T) {
	tsv := "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n" +
		"4\t1\t1\t1\t1\t0\t334\t386\t918\t20\t-1\t\n" +
		"5\t1\t1\t1\t1\t1\t334\t386\t220\t20\t91\tadmin.example.com\n" +
		"5\t1\t1\t1\t1\t2\t1210\t388\t42\t18\t95\tAdd\n" +
		"5\t1\t1\t1\t2\t1\t334\t500\t60\t20\t95\tDaemon\n" +
		"5\t1\t1\t1\t2\t2\t400\t500\t50\t20\t95\tport\n"
	got := parseTSV([]byte(tsv), 2)
	want := []Line{
		{X: 167, Y: 193, W: 110, H: 10, Text: "admin.example.com"},
		{X: 605, Y: 194, W: 21, H: 9, Text: "Add"},
		{X: 167, Y: 250, W: 58, H: 10, Text: "Daemon port"},
	}
	if len(got) != len(want) {
		t.Fatalf("got %d lines %+v, want %d", len(got), got, len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("line %d: got %+v, want %+v", i, got[i], want[i])
		}
	}
}

// The Windows script's output, read off a 2× copy: the languages line is not
// text, a CRLF must not end up in the text, and boxes come back halved.
func TestParseWinHalvesBoxesAndSkipsTheLanguages(t *testing.T) {
	out := "#langs en-US\r\n" +
		"1214\t388\t39\t16\tAdd\r\n" +
		"335\t722\t59\t18\t47831\r\n" +
		"garbage line\r\n"
	got := parseWin([]byte(out), 2)
	want := []Line{
		{X: 607, Y: 194, W: 19, H: 8, Text: "Add"},
		{X: 167, Y: 361, W: 29, H: 9, Text: "47831"},
	}
	if len(got) != len(want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("line %d: got %+v, want %+v", i, got[i], want[i])
		}
	}
}

// Two columns whose rows do not line up: the order must still be by row, and
// a line far below must not slip in between two of one row.
func TestReadingOrderGroupsRows(t *testing.T) {
	in := []Line{
		{X: 730, Y: 389, W: 70, H: 14, Text: "3 days ago"},
		{X: 820, Y: 380, W: 60, H: 14, Text: "O stars"},
		{X: 70, Y: 391, W: 50, H: 14, Text: "internal"},
		{X: 340, Y: 391, W: 290, H: 14, Text: "copy: ..."},
		{X: 820, Y: 409, W: 90, H: 14, Text: "0 watching"},
	}
	want := []string{"O stars", "internal", "copy: ...", "3 days ago", "0 watching"}
	got := reading(in)
	for i, w := range want {
		if got[i].Text != w {
			var names []string
			for _, l := range got {
				names = append(names, l.Text)
			}
			t.Fatalf("got %q, want %q", names, want)
		}
	}
}

// Every saved picture comes with "viewport = origin + image / scale"; the
// boxes printed by --text must already be in viewport pixels, so that the
// middle of one is a point to click.
func TestMapBackToTheViewport(t *testing.T) {
	cases := []struct {
		name   string
		scale  float64
		ox, oy int
		in     Line
		want   Line
	}{
		{"default 800 px of a 1600 px viewport", 0.5, 0, 0,
			Line{X: 606, Y: 194, W: 22, H: 10}, Line{X: 1212, Y: 388, W: 44, H: 20}},
		{"zoom of 300,400 at 2x", 2, 300, 400,
			Line{X: 100, Y: 50, W: 40, H: 20}, Line{X: 350, Y: 425, W: 20, H: 10}},
		{"full size", 1, 0, 0,
			Line{X: 10, Y: 20, W: 30, H: 40}, Line{X: 10, Y: 20, W: 30, H: 40}},
	}
	for _, c := range cases {
		if got := c.in.Map(c.scale, c.ox, c.oy); got != c.want {
			t.Errorf("%s: got %+v, want %+v", c.name, got, c.want)
		}
	}
}
