// tabshot is a screenshot-only bridge between a local command line and one
// browser tab. The daemon half (`tabshot serve`) queues commands for the
// browser extension; every other subcommand is a client that hands one command
// to the daemon and prints what came back.
//
// The boundary that matters is the shape of the answer, not the permissions:
// the extension returns pixels and yes/no, never text, DOM, cookies or URLs.
package main

import (
	"fmt"
	"os"

	"github.com/faradey/tabshot/internal/client"
	"github.com/faradey/tabshot/internal/daemon"
)

const usage = `tabshot — pixels in, coordinates out; the page itself never leaves the browser

  tabshot serve [--port N]                       run the local daemon (foreground)
  tabshot token [--copy]                         print (or copy) the token the extension must be given
  tabshot reload                                 make the extension reload itself from disk (after
                                                 a change to its code; not for one that has hung)
  tabshot text [FILE.png]                        no file: can this machine read text off a
                                                 screenshot, and with what (macOS Vision and Windows
                                                 OCR built in; else tesseract, if installed). With a file:
                                                 its text, points in image pixels

Every command below names a domain; the extension finds the tab itself and
refuses a domain that is not on its allow list.

  tabshot status  [--domain D]                   extension connected? tab for D open?
  tabshot shot    --domain D [--out F] [--width N | --full] [--zoom X,Y,W,H]
  tabshot click   --domain D X Y                 left click at viewport point
  tabshot type    --domain D [--at X,Y] [--replace] [--no-commit] TEXT
                                                 insert text into the focused (or clicked) field;
                                                 --replace swaps the field's whole content for it;
                                                 --no-commit skips the change/blur after it (search
                                                 fields of comboboxes that clear on blur)
  tabshot key     --domain D Enter|Tab|Escape|Backspace|ArrowDown|...
  tabshot scroll  --domain D DX DY [--at X,Y]    scroll the scrollable under the point (default: centre)
  tabshot refresh --domain D
  tabshot raise   --domain D                     bring the Chrome window holding D's tab to the front (macOS)
  tabshot resize  --domain D W H                 make the viewport exactly W×H CSS pixels
  tabshot upload  --domain D --at X,Y FILE...    hand local files to the file field or drop zone
                                                 at the point, as if picked in the file dialog
  tabshot copy    --domain D --at X,Y            put the value of the field at the point on the
                                                 clipboard; only its length is printed
  tabshot open    --url URL [--shot F]           bring an allow-listed page up on request: the
                                                 shared tab on that domain goes there, or a new
                                                 window opens on it. A screenshot of a page opened
                                                 this way needs "Capture without a click"

  tabshot session start [NAME] | stop            name and begin a recorded session, or close it.
                                                 Every command is recorded regardless; a gap of
                                                 15 min starts a new session. Watch them on the
                                                 extension's sessions page

Common flags: --shot F (take a screenshot after the action), --timeout SEC,
--text (with shot or --shot: also print the text read off the saved picture,
one line per line of text as X,Y<TAB>text, X,Y its middle in viewport CSS
pixels: a point to click. Costs about as many tokens as the picture; the gain
is exact characters and ready points. Reading happens on this machine, the
extension still sends pixels only. Where no
engine exists the line says "text: unavailable — why"; check first with
` + "`tabshot text`" + ` or ` + "`tabshot status`" + `).
Flags go before positional arguments. Coordinates are CSS pixels of the
viewport. Screenshots are downscaled to 800 px wide unless --width or --full
says otherwise; the output line gives the factor to multiply image pixels by.
`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	cmd, args := os.Args[1], os.Args[2:]
	var code int
	switch cmd {
	case "serve":
		code = daemon.Run(args)
	case "token":
		code = client.Token(args)
	case "session":
		code = client.Session(args)
	case "reload":
		code = client.Reload(args)
	case "raise":
		code = raiseWindow(args)
	case "text":
		code = client.Text(args)
	case "status", "shot", "click", "type", "key", "scroll", "refresh", "resize", "open", "upload", "copy":
		code = client.Run(cmd, args)
	case "help", "-h", "--help":
		fmt.Print(usage)
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n%s", cmd, usage)
		code = 2
	}
	os.Exit(code)
}
