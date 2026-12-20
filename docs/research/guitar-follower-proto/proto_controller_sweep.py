import sys, os
sys.argv = ['x']
src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'proto_controller.py')).read().split('if __name__ ==')[0]
exec(src)
print("player gamma  pref  rt_err follow | tempo_end  |asy|med  asy_mean  r_jit")
for gamma in (0.02, 0.2):
    for pref in (1.0, 0.95):
        for f in (0.3, 0.6, 1.0):
            for rte in (0.0, 0.03):
                STATE.clear()
                r = simulate(ours, pref_ratio=pref, rt_err=rte, gamma=gamma, follow=f)
                print(f"{gamma:12.2f} {pref:5.2f} {rte*1000:5.0f}ms {f:5.1f} | {r['tempo_end']:9.3f} {r['asy_med']:8.1f} {r['asy_mean']:9.1f} {r['r_jitter']:.4f}", flush=True)
