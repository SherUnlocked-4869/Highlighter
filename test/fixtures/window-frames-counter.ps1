$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class WindowFramesFixture {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr window, int command);

    public static void Run() {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        Screen display = Array.Find(Screen.AllScreens, screen => !screen.Primary);
        if (display == null) throw new InvalidOperationException("Secondary display required");
        Rectangle work = display.WorkingArea;
        using (Form a = new Form())
        using (Form b = new Form())
        using (Timer timer = new Timer())
        using (Font font = new Font("Segoe UI", 42, FontStyle.Bold)) {
            Size size = new Size(300, 180);
            a.Text = "Highlighter probe A";
            b.Text = "Highlighter probe B";
            a.StartPosition = b.StartPosition = FormStartPosition.Manual;
            a.Location = new Point(work.Left + 32, work.Top + 32);
            b.Location = new Point(work.Left + 32, work.Top + 280);
            a.ClientSize = b.ClientSize = size;
            a.BackColor = Color.Magenta;
            a.TopMost = true;
            int counter = 1;
            bool measure = Environment.GetEnvironmentVariable("HIGHLIGHTER_WINDOW_FIXTURE_MEASURE") == "1";
            bool lifecycle = Environment.GetEnvironmentVariable("HIGHLIGHTER_WINDOW_FIXTURE_LIFECYCLE") == "1";
            bool dual = Environment.GetEnvironmentVariable("HIGHLIGHTER_WINDOW_FIXTURE_DUAL") == "1";
            if (dual) a.Paint += (sender, e) => {
                e.Graphics.Clear(Color.FromArgb(counter, 131, 73));
                e.Graphics.DrawString(counter.ToString(), font, Brushes.White, 70, 40);
            };
            b.Paint += (sender, e) => {
                e.Graphics.Clear(Color.FromArgb(counter, 61, 133));
                e.Graphics.DrawString(counter.ToString(), font, Brushes.White, 70, 40);
            };
            timer.Interval = 300;
            timer.Tick += (sender, e) => {
                counter = counter == 254 ? 1 : counter + 1;
                if (lifecycle && counter == 8) timer.Interval = 62000;
                if (lifecycle && counter == 9) timer.Interval = 300;
                if (lifecycle && counter == 12) {
                    b.WindowState = FormWindowState.Minimized;
                    timer.Interval = 1400;
                }
                if (lifecycle && counter == 13) {
                    b.WindowState = FormWindowState.Normal;
                    timer.Interval = 300;
                }
                if (lifecycle && counter == 24) {
                    Rectangle oldBounds = b.Bounds;
                    b.Close();
                    Form replacement = new Form { Text = "Highlighter probe B", BackColor = Color.Magenta,
                        StartPosition = FormStartPosition.Manual, Bounds = oldBounds };
                    replacement.Show(a);
                    timer.Stop();
                    return;
                }
                if (measure && counter == 7) a.Location = b.Location;
                if (measure && counter == 18) {
                    b.Location = new Point(b.Left + 68, b.Top + 40);
                    a.Location = b.Location;
                }
                if (measure && counter == 65) timer.Interval = 1200;
                if (measure) {
                    Console.WriteLine("tick {0} {1}", counter, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                    Console.Out.Flush();
                }
                b.Invalidate();
                if (dual) a.Invalidate();
                if (measure) b.Update();
            };
            b.Show();
            // The hidden console startup flag may consume the first ShowWindow call.
            ShowWindow(b.Handle, 4);
            a.Show();
            a.Activate();
            SetForegroundWindow(a.Handle);
            Application.DoEvents();
            Point start = b.PointToScreen(new Point(20, 20));
            Console.WriteLine("{0} {1} {2} {3} {4} {5} {6}", a.Handle.ToInt64(), b.Handle.ToInt64(),
                start.X, start.Y, start.X + 240, start.Y + 130, GetForegroundWindow().ToInt64());
            if (dual) {
                Point first = a.PointToScreen(new Point(20, 20));
                Console.WriteLine("first {0} {1} {2} {3}", first.X, first.Y, first.X + 240, first.Y + 130);
            }
            Console.Out.Flush();
            timer.Start();
            Application.Run(a);
        }
    }
}
'@
[WindowFramesFixture]::Run()
