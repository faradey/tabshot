package main

import (
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
)

// raiseScript brings the Chrome window whose active tab is on the given host
// to the front. A covered window stops painting, so shot falls back to a stale
// frame and scroll/click feedback goes missing; raising it first avoids that.
// The domain is passed as an argument, never spliced into the script text.
const raiseScript = `on run argv
	set d to item 1 of argv
	tell application "Google Chrome"
		repeat with w in windows
			set u to URL of active tab of w
			if u contains ("://" & d & "/") or u contains ("." & d & "/") then
				set index of w to 1
				return "raised"
			end if
		end repeat
	end tell
	return "no window"
end run`

var raiseDomain = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)

// raiseWindow implements `tabshot raise --domain D`. It runs on the local
// machine only (AppleScript); it does not go through the daemon or extension.
func raiseWindow(args []string) int {
	domain := ""
	for i := 0; i < len(args); i++ {
		if args[i] == "--domain" && i+1 < len(args) {
			domain = args[i+1]
			i++
		}
	}
	if domain == "" {
		fmt.Fprintln(os.Stderr, "usage: tabshot raise --domain D")
		return 2
	}
	domain = strings.ToLower(domain)
	if !raiseDomain.MatchString(domain) {
		fmt.Fprintf(os.Stderr, "error: %q is not a domain\n", domain)
		return 2
	}
	if runtime.GOOS != "darwin" {
		fmt.Fprintln(os.Stderr, "error: raise works on macOS only")
		return 1
	}
	out, err := exec.Command("osascript", "-e", raiseScript, domain).CombinedOutput()
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: osascript: %v: %s\n", err, strings.TrimSpace(string(out)))
		return 1
	}
	result := strings.TrimSpace(string(out))
	if result != "raised" {
		fmt.Fprintf(os.Stderr, "error: no Chrome window with an active tab on %s\n", domain)
		return 1
	}
	fmt.Println("ok")
	return 0
}
