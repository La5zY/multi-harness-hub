// 仅限隔离测试。事件发给测试源自己的窗口，由 AppKit 负责跨进程传递真实文件拖拽。
// 调用参数依次为编辑器 PID、屏幕坐标 x/y、拖动源的水平偏移、一个或多个临时文件路径。
#import <Cocoa/Cocoa.h>
#import <unistd.h>

static NSWindow *sourceWindow;
static pid_t editorPID;
static BOOL cancelDrag;

// 只允许测试窗体或指定的隔离 VS Code 实例位于拖动路径下。
static pid_t ownerAt(NSPoint point) {
    NSInteger number = [NSWindow windowNumberAtPoint:point belowWindowWithWindowNumber:0];
    if (number <= 0) return -1;
    NSArray *matches = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, (CGWindowID)number));
    return matches.count == 1 ? [matches[0][(id)kCGWindowOwnerPID] intValue] : -1;
}

// 只向本应用的事件队列投递。用户按住鼠标或目标被遮挡时立即停止。
static void postMouse(NSEventType type, NSPoint screenPoint) {
    pid_t owner = ownerAt(screenPoint);
    if ((owner != editorPID && owner != getpid()) ||
        (type == NSEventTypeLeftMouseDown && owner != getpid()) ||
        (type == NSEventTypeLeftMouseUp && owner != (cancelDrag ? getpid() : editorPID))) exit(70);
    if (CGEventSourceButtonState(kCGEventSourceStateHIDSystemState, kCGMouseButtonLeft)) exit(71);
    NSEvent *event = [NSEvent mouseEventWithType:type
        location:[sourceWindow convertPointFromScreen:screenPoint]
        modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime
        windowNumber:sourceWindow.windowNumber context:nil eventNumber:0 clickCount:1 pressure:1.0];
    [NSApp postEvent:event atStart:NO];
}

@interface FileDragSource : NSView <NSDraggingSource>
@property BOOL started;
@property (nonatomic, strong) NSArray<NSURL *> *files;
@end

@implementation FileDragSource
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
- (void)mouseDown:(NSEvent *)event {}
- (void)mouseDragged:(NSEvent *)event {
    if (self.started) return;
    self.started = YES;
    NSMutableArray *items = [NSMutableArray array];
    for (NSURL *file in self.files) {
        NSDraggingItem *item = [[NSDraggingItem alloc] initWithPasteboardWriter:file];
        [item setDraggingFrame:NSMakeRect(20, 20, 24, 24) contents:[NSImage imageNamed:NSImageNameMultipleDocuments]];
        [items addObject:item];
    }
    NSDraggingSession *session = [self beginDraggingSessionWithItems:items event:event source:self];
    session.animatesToStartingPositionsOnCancelOrFail = NO;
}
- (NSDragOperation)draggingSession:(NSDraggingSession *)session sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
    return NSDragOperationCopy;
}
- (void)draggingSession:(NSDraggingSession *)session endedAtPoint:(NSPoint)point operation:(NSDragOperation)op {
    // 仅报告系统结果。调用方还要核对接收目标与文件内容。
    NSDragOperation expected = cancelDrag ? NSDragOperationNone : NSDragOperationCopy;
    if (op != expected) {
        fprintf(stderr, "AppKit drag ended at (%.1f, %.1f), op %lu, expected %lu\n",
            point.x, point.y, (unsigned long)op, (unsigned long)expected);
        exit(2);
    }
    exit(0);
}
@end

// 只接受测试可执行文件所在临时目录内的文件和子目录。
int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc < 6) return 64; // targetPID, screenX, screenY, horizontalOffset, file...
        editorPID = atoi(argv[1]);
        if (editorPID <= 1 || editorPID == getpid()) return 64;
        NSString *executable = NSProcessInfo.processInfo.arguments.firstObject.stringByResolvingSymlinksInPath;
        NSString *dir = executable.stringByDeletingLastPathComponent;
        NSString *temporary = NSTemporaryDirectory().stringByResolvingSymlinksInPath;
        if (![dir hasPrefix:[temporary stringByAppendingString:@"/"]] &&
            ![dir hasPrefix:@"/tmp/"] && ![dir hasPrefix:@"/private/tmp/"]) return 66;
        NSString *prefix = [dir stringByAppendingString:@"/"];
        NSMutableArray *files = [NSMutableArray array];
        for (int n = 5; n < argc; n++) {
            NSString *file = [NSString stringWithUTF8String:argv[n]].stringByResolvingSymlinksInPath;
            if (![file hasPrefix:prefix] ||
                ![NSFileManager.defaultManager fileExistsAtPath:file]) return 66;
            [files addObject:[NSURL fileURLWithPath:file]];
        }
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        // 虚拟显示器没有物理鼠标，AppKit 会直接取消合成拖动。只在独立测试进程写入临时文件的拖放类型。
        if ([NSProcessInfo.processInfo.environment[@"HUB_TEST_VIRTUAL_DISPLAY"] boolValue]) {
            NSPasteboard *board = [NSPasteboard pasteboardWithName:NSPasteboardNameDrag];
            [board clearContents];
            if (![board writeObjects:files]) return 75;
            // 拖放板的类型只在来源应用存活时可用，保留足够的系统采样时间。
            [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.20]];
            return 0;
        }
        NSPoint target = NSMakePoint(atof(argv[2]), NSMaxY(NSScreen.screens.firstObject.frame) - atof(argv[3]));
        NSPoint start = NSMakePoint(target.x + atof(argv[4]), target.y);
        sourceWindow = [[NSWindow alloc] initWithContentRect:NSMakeRect(start.x - 32, start.y - 32, 64, 64)
            styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
        sourceWindow.level = NSFloatingWindowLevel;
        FileDragSource *source = [[FileDragSource alloc] initWithFrame:NSMakeRect(0, 0, 64, 64)];
        source.files = files;
        sourceWindow.contentView = source;
        [sourceWindow orderFrontRegardless];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), dispatch_get_global_queue(0, 0), ^{ exit(77); });
        BOOL fast = [NSProcessInfo.processInfo.environment[@"HUB_TEST_FAST_DRAG"] boolValue];
        cancelDrag = [NSProcessInfo.processInfo.environment[@"HUB_TEST_CANCEL_DRAG"] boolValue];
        NSInteger moves = fast ? 6 : 20;
        NSInteger release = 10 + moves + (fast ? 3 : 9);
        __block NSInteger step = 0;
        NSTimer *timer = [NSTimer timerWithTimeInterval:(fast ? 0.012 : 0.025) repeats:YES block:^(NSTimer *timer) {
            if (++step < 10) return;
            if (step == 10) {
                if (ownerAt(target) != editorPID) {
                    fprintf(stderr, "Isolated test window is covered, skipping input (expected %d, actual %d).\n", editorPID, ownerAt(target));
                    exit(73);
                }
                for (NSInteger j = 0; j <= moves; j++) {
                    pid_t owner = ownerAt(NSMakePoint(start.x + (target.x - start.x) * j / moves, start.y));
                    if (owner != editorPID && owner != getpid()) exit(74);
                }
                postMouse(NSEventTypeLeftMouseDown, start);
            } else if (step < release) {
                double progress = fmin((step - 10.) / moves, 1.);
                // 松手前仍保持短距离移动，让低帧率虚拟显示器也会发送 dragover。
                if (step > 10 + moves) progress = cancelDrag ? 0 : 1. - (release - step) / 100.;
                postMouse(NSEventTypeLeftMouseDragged, NSMakePoint(start.x + (target.x - start.x) * progress, start.y));
            } else if (step == release) {
                postMouse(NSEventTypeLeftMouseUp, cancelDrag ? start : target);
            }
        }];
        [NSRunLoop.mainRunLoop addTimer:timer forMode:NSRunLoopCommonModes];
        [NSApp run];
    }
    return 80;
}
