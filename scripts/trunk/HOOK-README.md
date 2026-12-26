# trunk hook 调用点
train组候选: python3 scripts/trunk/trunk_hook.py train --push-queue P --task-table T
deploy完成: python3 scripts/trunk/trunk_hook.py deploy --deployed-sha SHA --signals S --push-queue P --task-table T
shadow默认关,REAL hook内恒剥离永不开。测试24 OK(hook2+caller22)。
