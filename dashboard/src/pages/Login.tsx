import { useState, useEffect } from "react";
import { useNavigate, Link } from "react-router-dom";
import { Lock, Mail, Sun, Moon, ArrowRight, ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import { signInWithCredentials, syncSessionToStorage } from "@/lib/supabase";
import { useAppTheme } from "@/lib/theme";

const Field = ({
  id,
  label,
  icon: Icon,
  ...input
}: { id: string; label: string; icon: typeof Mail } & React.ComponentProps<typeof Input>) => (
  <div className="space-y-1.5">
    <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
      {label}
    </label>
    <div className="relative">
      <Icon
        className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground"
        strokeWidth={1.75}
      />
      <Input id={id} required {...input} className={`h-11 pl-9 bg-background ${input.className ?? ""}`} />
    </div>
  </div>
);

const Login = () => {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();
  const { theme, toggleTheme } = useAppTheme();

  useEffect(() => {
    void syncSessionToStorage().then((ok) => {
      if (ok) {
        navigate("/", { replace: true });
      }
    });
  }, [navigate]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      const result = await signInWithCredentials(email, password);
      if (result.ok && result.session) {
        toast.success(
          `Đăng nhập thành công (${result.session.role === "admin" ? "Quản trị viên" : "Cán bộ theo dõi"})`
        );
        navigate("/", { replace: true });
      } else {
        toast.error(result.error || "Thông tin xác thực chưa chính xác.");
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="relative min-h-[100dvh] flex items-center justify-center bg-[hsl(var(--chrome))] text-foreground overflow-hidden px-4 py-10">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0"
        style={{
          background: "radial-gradient(60% 50% at 50% 0%, hsl(var(--primary) / 0.14), transparent 70%)",
        }}
      />

      <button
        type="button"
        onClick={toggleTheme}
        title={theme === "dark" ? "Chuyển sang giao diện Sáng" : "Chuyển sang giao diện Tối"}
        aria-label="Đổi giao diện"
        className="absolute top-4 right-4 z-10 h-9 w-9 rounded-full flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-background/60 transition-colors"
      >
        {theme === "dark" ? <Sun className="w-4 h-4" strokeWidth={1.75} /> : <Moon className="w-4 h-4" strokeWidth={1.75} />}
      </button>

      <main className="relative z-10 w-full max-w-[380px]">
        <div className="surface-panel p-7">
          <div className="flex flex-col items-center text-center mb-6">
            <div className="w-12 h-12 rounded-2xl bg-white/80 dark:bg-white/10 backdrop-blur-md p-1.5 border border-white/80 dark:border-white/15 flex items-center justify-center shadow-xs">
              <img src="/Logo-Bo-Cong-An.webp" alt="Huy hiệu Công an nhân dân" className="w-full h-full object-contain" />
            </div>
            <h1 className="mt-3 text-xl font-bold tracking-tight">CAHY CyberWatch</h1>
            <p className="mt-0.5 text-xs text-muted-foreground">Đăng nhập Quản trị & Điều hành</p>
          </div>

          <form onSubmit={submit} className="space-y-4">
            <Field
              id="login-email"
              label="Email công vụ"
              icon={Mail}
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="admin@cahy.gov.vn"
            />
            <Field
              id="login-password"
              label="Mật khẩu"
              icon={Lock}
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
            />

            <Button type="submit" disabled={loading} className="w-full h-11 font-semibold tactile-press gap-2">
              {loading ? (
                <>
                  <span className="h-4 w-4 rounded-full border-2 border-primary-foreground/30 border-t-primary-foreground animate-spin" />
                  Đang xác thực...
                </>
              ) : (
                <>
                  Đăng nhập
                  <ArrowRight className="w-4 h-4" strokeWidth={1.75} />
                </>
              )}
            </Button>
          </form>

          <Link
            to="/"
            className="mt-4 w-full inline-flex items-center justify-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-primary transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" strokeWidth={1.75} />
            Quay lại trang theo dõi công khai
          </Link>
        </div>
      </main>
    </div>
  );
};

export default Login;
