// AdouPlay 清单126 纹理芯原型 helper（Windows 专用，运行时由系统
// .NET Framework csc.exe 编译到用户数据目录；无第三方依赖）。
// 原理：mpv 子窗口已由核显硬解直出，DWM 合成器手里就有它的
// 纹理。DwmRegisterThumbnail 让 DWM 把同一窗口实时镜像进一个
// 透明点击穿透的覆盖窗，贴在画布/回显图层框上——不抓图、
// 不回读像素、不重复解码，预览帧率跟输出一致。
// 协议：stdin 每行一个 JSON：
// {"cmd":"sync","owner":123,"items":[{"id":"canvas|v1",
//   "src":456,"x":0,"y":0,"w":640,"h":360,"visible":true}]}
// {"cmd":"quit"}  stdout 回 {"ok":true,"count":n} / {"ok":false,...}
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;

internal static class Native {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateWindowEx(int exStyle, string cls,
    string title, int style, int x, int y, int w, int h, IntPtr parent,
    IntPtr menu, IntPtr inst, IntPtr param);
  [DllImport("user32.dll")]
  public static extern bool DestroyWindow(IntPtr h);
  [DllImport("user32.dll")]
  public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x,
    int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")]
  public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern ushort RegisterClassEx(ref WndClassEx wc);
  [DllImport("user32.dll")]
  public static extern IntPtr DefWindowProc(IntPtr h, uint msg,
    IntPtr wp, IntPtr lp);
  [DllImport("user32.dll")]
  public static extern bool GetMessage(out Msg msg, IntPtr h, uint min,
    uint max);
  [DllImport("user32.dll")]
  public static extern bool TranslateMessage(ref Msg msg);
  [DllImport("user32.dll")]
  public static extern IntPtr DispatchMessage(ref Msg msg);
  [DllImport("user32.dll")]
  public static extern bool PostThreadMessage(uint tid, uint msg,
    IntPtr wp, IntPtr lp);
  [DllImport("kernel32.dll")]
  public static extern uint GetCurrentThreadId();
  [DllImport("dwmapi.dll")]
  public static extern int DwmRegisterThumbnail(IntPtr dest, IntPtr src,
    out IntPtr thumb);
  [DllImport("dwmapi.dll")]
  public static extern int DwmUnregisterThumbnail(IntPtr thumb);
  [DllImport("dwmapi.dll")]
  public static extern int DwmUpdateThumbnailProperties(IntPtr thumb,
    ref ThumbProps props);
  [DllImport("dwmapi.dll")]
  public static extern int DwmQueryThumbnailSourceSize(IntPtr thumb,
    out Size size);
  [StructLayout(LayoutKind.Sequential)]
  public struct Size { public int cx; public int cy; }

  public delegate IntPtr WndProc(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct WndClassEx {
    public uint cbSize; public uint style; public WndProc proc;
    public int clsExtra; public int wndExtra; public IntPtr inst;
    public IntPtr icon; public IntPtr cursor; public IntPtr brush;
    public string menu; public string className; public IntPtr iconSm;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct Msg {
    public IntPtr hwnd; public uint message; public IntPtr wParam;
    public IntPtr lParam; public uint time; public int x; public int y;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct Rect { public int left, top, right, bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct ThumbProps {
    public uint flags; public Rect dest; public Rect source;
    public byte opacity; [MarshalAs(UnmanagedType.Bool)] public bool visible;
    [MarshalAs(UnmanagedType.Bool)] public bool sourceClientOnly;
  }
}

internal sealed class Overlay {
  public IntPtr Window; public IntPtr Thumb; public IntPtr Source;
}

internal static class Program {
  private static readonly Dictionary<string, Overlay> Items =
    new Dictionary<string, Overlay>();
  private static Native.WndProc proc; // 防 GC 回收委托
  private static uint mainTid;

  private static IntPtr Proc(IntPtr h, uint msg, IntPtr wp, IntPtr lp) {
    return Native.DefWindowProc(h, msg, wp, lp);
  }

  private static string Str(string json, string key) {
    Match m = Regex.Match(json, "\"" + key + "\"\\s*:\\s*\"([^\"]*)\"");
    return m.Success ? m.Groups[1].Value : "";
  }
  private static long Num(string json, string key, long fallback) {
    Match m = Regex.Match(json, "\"" + key + "\"\\s*:\\s*(-?\\d+)");
    long v; return m.Success && long.TryParse(m.Groups[1].Value, out v)
      ? v : fallback;
  }

  private static void Remove(string id) {
    Overlay o;
    if (!Items.TryGetValue(id, out o)) return;
    if (o.Thumb != IntPtr.Zero) Native.DwmUnregisterThumbnail(o.Thumb);
    if (o.Window != IntPtr.Zero) Native.DestroyWindow(o.Window);
    Items.Remove(id);
  }

  // 在消息线程执行（窗口归属线程），stdin 线程只投递
  private static int Sync(string line) {
    long owner = Num(line, "owner", 0);
    var seen = new HashSet<string>();
    foreach (Match m in Regex.Matches(line, "\\{[^{}]*\"id\"[^{}]*\\}")) {
      string item = m.Value;
      string id = Str(item, "id");
      long src = Num(item, "src", 0);
      int x = (int)Num(item, "x", 0), y = (int)Num(item, "y", 0);
      int w = Math.Max(2, (int)Num(item, "w", 2));
      int h = Math.Max(2, (int)Num(item, "h", 2));
      bool visible = item.Contains("\"visible\":true") ||
        item.Contains("\"visible\": true");
      if (id.Length == 0 || src == 0) continue;
      seen.Add(id);
      Overlay o;
      if (!Items.TryGetValue(id, out o) || o.Source != (IntPtr)src ||
          !Native.IsWindow(o.Window)) {
        Remove(id);
        // WS_POPUP | WS_VISIBLE，扩展：分层+透明穿透+工具窗+不激活
        IntPtr win = Native.CreateWindowEx(
          0x00080000 | 0x00000020 | 0x00000080 | 0x08000000,
          "AdouPlayDwmOverlay", "", unchecked((int)0x80000000),
          x, y, w, h, (IntPtr)owner, IntPtr.Zero, IntPtr.Zero,
          IntPtr.Zero);
        if (win == IntPtr.Zero) continue;
        IntPtr thumb;
        int hr = Native.DwmRegisterThumbnail(win, (IntPtr)src, out thumb);
        if (hr != 0) { Native.DestroyWindow(win); continue; }
        o = new Overlay { Window = win, Thumb = thumb, Source = (IntPtr)src };
        Items[id] = o;
      }
      Native.SetWindowPos(o.Window, IntPtr.Zero, x, y, w, h,
        0x0010 /*NOACTIVATE*/ | 0x0040 /*SHOWWINDOW*/);
      // 被画布/回显框裁掉的部分按比例裁源，不拉伸变形
      Native.Size srcSize;
      Native.DwmQueryThumbnailSourceSize(o.Thumb, out srcSize);
      int cl = (int)Num(item, "cropLeft", 0), ct = (int)Num(item, "cropTop", 0);
      int cr = (int)Num(item, "cropRight", 0), cb = (int)Num(item, "cropBottom", 0);
      var props = new Native.ThumbProps {
        flags = 0x1 | 0x2 | 0x4 | 0x8 | 0x10,
        dest = new Native.Rect { left = 0, top = 0, right = w, bottom = h },
        source = new Native.Rect {
          left = srcSize.cx * cl / 10000, top = srcSize.cy * ct / 10000,
          right = Math.Max(1, srcSize.cx - srcSize.cx * cr / 10000),
          bottom = Math.Max(1, srcSize.cy - srcSize.cy * cb / 10000),
        },
        opacity = 255, visible = visible, sourceClientOnly = true,
      };
      Native.DwmUpdateThumbnailProperties(o.Thumb, ref props);
      Native.ShowWindow(o.Window, visible ? 4 /*SHOWNOACTIVATE*/ : 0);
    }
    var stale = new List<string>();
    foreach (string id in Items.Keys) if (!seen.Contains(id)) stale.Add(id);
    foreach (string id in stale) Remove(id);
    return Items.Count;
  }

  [STAThread]
  private static int Main() {
    mainTid = Native.GetCurrentThreadId();
    proc = Proc;
    var wc = new Native.WndClassEx {
      cbSize = (uint)Marshal.SizeOf(typeof(Native.WndClassEx)),
      proc = proc, className = "AdouPlayDwmOverlay",
    };
    Native.RegisterClassEx(ref wc);
    var queue = new Queue<string>();
    var reader = new Thread(() => {
      string line;
      while ((line = Console.ReadLine()) != null) {
        lock (queue) queue.Enqueue(line);
        Native.PostThreadMessage(mainTid, 0x8001, IntPtr.Zero, IntPtr.Zero);
        if (line.Contains("\"quit\"")) break;
      }
      Native.PostThreadMessage(mainTid, 0x8002, IntPtr.Zero, IntPtr.Zero);
    });
    reader.IsBackground = true;
    reader.Start();
    Console.WriteLine("{\"ok\":true,\"ready\":true}");
    Console.Out.Flush();
    Native.Msg msg;
    while (Native.GetMessage(out msg, IntPtr.Zero, 0, 0)) {
      if (msg.message == 0x8001) {
        string line = null;
        lock (queue) if (queue.Count > 0) line = queue.Dequeue();
        if (line != null) {
          try {
            if (line.Contains("\"quit\"")) break;
            int n = Sync(line);
            Console.WriteLine("{\"ok\":true,\"count\":" + n + "}");
          } catch (Exception e) {
            Console.WriteLine("{\"ok\":false,\"error\":\"" +
              e.Message.Replace("\"", "'") + "\"}");
          }
          Console.Out.Flush();
        }
        continue;
      }
      if (msg.message == 0x8002) break;
      Native.TranslateMessage(ref msg);
      Native.DispatchMessage(ref msg);
    }
    var ids = new List<string>(Items.Keys);
    foreach (string id in ids) Remove(id);
    return 0;
  }
}
